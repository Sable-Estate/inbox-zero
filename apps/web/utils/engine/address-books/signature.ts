import { load } from "cheerio";
import EmailReplyParser from "email-reply-parser";
import { normalizeLinkedinUrl } from "@/utils/engine/address-books/linkedin";
import { getOwnSignatureHtml } from "@/utils/email/signature-normalization";

// Our choice: with no marked signature, the last lines of what they wrote.
const LAST_LINES = 12;
const URL_PATTERN =
  /(?:https?:\/\/|(?<![\w.-])(?:[a-z]{2,3}\.)?(?:www\.)?linkedin\.com\/)[^\s<>"')\]]+/gi;

const QUOTE_SELECTORS = [
  ".gmail_quote_container",
  ".gmail_quote",
  ".gmail_attr",
  "blockquote",
  ".yahoo_quoted",
  "[id^='mail-app-auto-quote']",
].join(", ");

// Mail programs that write a header of the quoted part and then the quoted
// part itself as what follows it, not inside it.
const QUOTE_STARTS = [
  "#divRplyFwdMsg",
  "#appendonsend",
  "#OLK_SRC_BODY_SECTION",
  ".moz-cite-prefix",
  ".moz-forward-container",
].join(", ");

// Forwarded and original-message markers in a plain text, whatever the
// language is not knowable; these are the ones mail programs write themselves.
const FORWARD_MARKERS = [
  /^-{2,}\s*(forwarded message|original message)\s*-{2,}\s*$/i,
  /^begin forwarded message:?\s*$/i,
  /^_{10,}\s*$/,
];

export type MailText = {
  html?: string | null;
  text?: string | null;
  // The message answers another one: a quote is there, even if it cannot be
  // told apart from what they wrote.
  reply?: boolean;
};

// The one LinkedIn person address of what the sender wrote, or null: nothing,
// two different people, or only a company page. No link is opened; wrapped
// links are only read as text.
export function linkedinFromSignature(mail: MailText): string | null {
  const area = ownArea(mail);
  const found = new Set<string>();
  for (const raw of urlsIn(area)) {
    const url = normalizeLinkedinUrl(unwrapLink(raw));
    if (url) found.add(url);
  }
  return found.size === 1 ? [...found][0] : null;
}

// Only what the sender wrote: their marked signature, else the last lines
// before the quote.
function ownArea({ html, text, reply }: MailText): string {
  if (html?.trim()) {
    // First without what others wrote, so that a signature in a quote or in a
    // forwarded part is never taken for theirs.
    const own = withoutQuotes(html);
    const signature = getOwnSignatureHtml(own.html);
    if (signature) return linkedText(signature);
    // The last lines of a reply are the quote's if no quote could be found.
    if (reply && !own.quoted) return "";
    return lastLines(linkedText(own.html));
  }
  const own = ownPlainText(text ?? "");
  if (reply && !own.quoted) return "";
  return lastLines(own.text);
}

function withoutQuotes(html: string) {
  const $ = load(html, null, false);
  // A line that only says "forwarded message" starts the forwarded part, in
  // any program.
  const forwardLines = $("*")
    .toArray()
    .filter((el) => {
      const own = $(el)
        .contents()
        .toArray()
        .map((n) => (n.type === "text" ? n.data : ""))
        .join("")
        .trim();
      return own !== "" && FORWARD_MARKERS.slice(0, 2).some((m) => m.test(own));
    });
  const starts = [...$(QUOTE_STARTS).toArray(), ...forwardLines];
  const quoted = starts.length > 0 || $(QUOTE_SELECTORS).length > 0;
  $(QUOTE_SELECTORS).remove();
  for (const start of starts) {
    // Everything after it, at every level, belongs to the quote.
    for (
      let node: (typeof start)["parent"] | typeof start = start;
      node;
      node = node.parent
    ) {
      $(node).nextAll().remove();
    }
    $(start).remove();
  }
  return { html: $.root().html() ?? "", quoted };
}

// Text with the address of each link written after the link's own words.
function linkedText(html: string) {
  const $ = load(html, null, false);
  $("a[href]").each((_i, a) => {
    const href = $(a).attr("href") ?? "";
    $(a).append(` ${href} `);
  });
  $("br").replaceWith("\n");
  $("p, div, li, tr, h1, h2, h3, h4, h5, h6, table").each((_i, el) => {
    $(el).append("\n");
  });
  return $.root().text();
}

function ownPlainText(text: string) {
  const lines = text.replace(/\r\n?/g, "\n").split("\n");
  const cut = lines.findIndex((line) =>
    FORWARD_MARKERS.some((marker) => marker.test(line.trim())),
  );
  const own = cut === -1 ? lines : lines.slice(0, cut);
  const fragments = new EmailReplyParser().read(own.join("\n")).getFragments();
  // The signature is not visible text to the parser, but it is theirs.
  return {
    text: fragments
      .filter((fragment) => !fragment.isQuoted())
      .map((fragment) => fragment.getContent())
      .join("\n"),
    quoted: cut !== -1 || fragments.some((fragment) => fragment.isQuoted()),
  };
}

function lastLines(text: string) {
  return text
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean)
    .slice(-LAST_LINES)
    .join("\n");
}

// Addresses in the text, also one a program broke over lines inside < >.
function urlsIn(area: string) {
  const joined = area.replace(
    /<([^<>]*)>/g,
    (_m, inner: string) => ` ${inner.replace(/\s+/g, "")} `,
  );
  return joined.match(URL_PATTERN) ?? [];
}

// Microsoft Safe Links and Google redirects carry the real address in a
// parameter. Read as text only.
function unwrapLink(raw: string) {
  let current = raw.replace(/[.,;:!?]+$/, "");
  for (let i = 0; i < 3; i++) {
    let url: URL;
    try {
      url = new URL(
        /^https?:\/\//i.test(current) ? current : `https://${current}`,
      );
    } catch {
      return current;
    }
    const host = url.hostname.toLowerCase();
    const inner = host.endsWith(".safelinks.protection.outlook.com")
      ? url.searchParams.get("url")
      : (host === "www.google.com" || host === "google.com") &&
          url.pathname === "/url"
        ? (url.searchParams.get("q") ?? url.searchParams.get("url"))
        : null;
    if (!inner) return current;
    current = inner;
  }
  return current;
}

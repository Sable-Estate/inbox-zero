import { load, type CheerioAPI } from "cheerio";

type AnyNode = ReturnType<CheerioAPI["root"]>[number]["children"][number];

const KEPT_TAGS = new Set([
  "p",
  "br",
  "b",
  "strong",
  "i",
  "em",
  "u",
  "ul",
  "ol",
  "li",
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "blockquote",
  "table",
  "thead",
  "tbody",
  "tfoot",
  "tr",
  "th",
  "td",
  "caption",
  "a",
]);
const VOID_TAGS = new Set(["br"]);
const PICTURE_TAGS = new Set(["img", "image"]);
const DROPPED_WITH_CONTENT = new Set([
  "script",
  "style",
  "template",
  "textarea",
  "title",
  "noscript",
  "iframe",
  "noembed",
  "noframes",
  "xmp",
  "head",
]);
// Parsing time grows with how deep tags are nested, so a text with this many
// tags shows as plain text instead.
const MAX_TAG_STARTS = 20_000;
const LINK_PROTOCOLS = new Set(["http:", "https:", "mailto:"]);

/**
 * HTML an AI wrote, reduced to a short list of tags. A picture becomes its alt
 * text, every other tag outside the list is dropped and its text stays, and
 * the only attribute left is the address of a link. The result is complete
 * HTML: every tag it opens is closed.
 */
export function sanitizeAiHtml(html: string): string {
  if (html.split("<", MAX_TAG_STARTS + 1).length > MAX_TAG_STARTS) {
    return escapeText(html);
  }

  const root = load(html, { xml: { xmlMode: false } }, false)
    .root()
    .get(0);
  if (!root) return "";

  // Nesting can be as deep as the input is long, so this is not recursive.
  let output = "";
  const closers: string[] = [];
  const stack: { nodes: AnyNode[]; index: number }[] = [
    { nodes: root.children, index: 0 },
  ];

  while (stack.length) {
    const frame = stack[stack.length - 1];
    const node = frame.nodes[frame.index++];

    if (!node) {
      stack.pop();
      output += closers.pop() ?? "";
      continue;
    }

    if (node.type === "text") {
      output += escapeText(node.data);
      continue;
    }

    if (node.type !== "tag") continue;

    const tag = node.name.toLowerCase();

    if (PICTURE_TAGS.has(tag) || isImageInput(tag, node.attribs)) {
      output += escapeText(node.attribs.alt ?? "");
      continue;
    }

    if (DROPPED_WITH_CONTENT.has(tag)) continue;

    let opening = "";
    let closing = "";
    if (KEPT_TAGS.has(tag)) {
      const attributes = keptAttributes(tag, node.attribs);
      if (tag === "a" && !attributes) {
        // A link without a usable address is its text.
      } else if (VOID_TAGS.has(tag)) {
        output += `<${tag}>`;
        continue;
      } else {
        opening = `<${tag}${attributes ?? ""}>`;
        closing = `</${tag}>`;
      }
    }

    output += opening;
    closers.push(closing);
    stack.push({ nodes: node.children, index: 0 });
  }

  return output;
}

function isImageInput(tag: string, attribs: Record<string, string>) {
  return tag === "input" && attribs.type?.trim().toLowerCase() === "image";
}

function keptAttributes(tag: string, attribs: Record<string, string>) {
  if (tag === "a") {
    const href = safeHref(attribs.href);
    return href ? ` href="${escapeAttribute(href)}"` : null;
  }
  if (tag === "td" || tag === "th") {
    return ["colspan", "rowspan"]
      .filter((name) => /^\d{1,3}$/.test(attribs[name] ?? ""))
      .map((name) => ` ${name}="${attribs[name]}"`)
      .join("");
  }
  return "";
}

function safeHref(href: string | undefined) {
  if (!href) return null;
  try {
    const url = new URL(href.trim());
    return LINK_PROTOCOLS.has(url.protocol) ? url.href : null;
  } catch {
    return null;
  }
}

function escapeText(text: string) {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

function escapeAttribute(value: string) {
  return escapeText(value).replace(/"/g, "&quot;");
}

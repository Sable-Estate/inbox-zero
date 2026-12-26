import * as he from "he";
import { emailToContent, type EmailToContentOptions } from "@/utils/mail";
import {
  HIDDEN_BY_DEFAULT,
  MIN_HIDDEN_PIECE_LENGTH,
  REMOVED_TAGS,
  removeHiddenHtml,
} from "@/utils/ai/hidden-html";
import { readableText } from "@/utils/ai/readable-text";
import type { ParsedMessage } from "@/utils/types";

/** Fields of tool results that may hold html. */
export const TOOL_HTML_KEYS = [
  "description",
  "html",
  "textHtml",
  "bodyHtml",
  "htmlBody",
];

const PREVIEW_MAX_LENGTH = 200;
const PREVIEW_HTML_LENGTH = 32_000;
const PREVIEW_STYLE_LENGTH = 300_000;
const LINK_IN_TEXT = /<?\bhttps?:\/\/[^\s>]*>?/gi;
const MIN_MATCHED_LINE_LENGTH = 4;
const EMPTY_HTML = "<p></p>";
const DATA_URI = /data:[^"')\s]{200,}/gi;
const TAG_OR_COMMENT =
  /<(?:(\/?)([a-z][a-z0-9-]*)(\s[^<>]*)?\/?>|!--|!doctype\b)/gi;
// Words that are tags of their own accord, among them every element a reader
// never sees. Any other tag name is also an ordinary word, so it counts with an
// attribute or a closing tag.
const SURE_TAG_NAMES = new Set([
  ..."html head body div span p br hr img table thead tbody tr td th ul ol li h1 h2 h3 h4 h5 h6 b i u em strong font center blockquote pre style script iframe".split(
    " ",
  ),
  ...HIDDEN_BY_DEFAULT,
  ...REMOVED_TAGS,
]);
const BRACKET_START = /<[a-z!/?][^<>]*>?/gi;
const ATTRIBUTE_OF_TAG = /(?:^|\s)(?:[^\s=/"'<>]+\s*=|hidden(?=[\s/]|$))/i;
const HTML_TAG_NAMES = new Set([
  ..."a abbr address area article aside audio b base bdi bdo blockquote body br button canvas caption center cite code col colgroup data datalist dd del details dfn dialog div dl dt em embed fieldset figcaption figure font footer form h1 h2 h3 h4 h5 h6 head header hr html i iframe img input ins kbd label legend li link main map mark menu meta meter nav noscript object ol optgroup option output p param picture pre progress q rp rt ruby s samp script section select small source span strike strong style sub summary sup svg table tbody td template textarea tfoot th thead time title tr track tt u ul var video wbr acronym applet basefont bgsound big blink dir frame frameset hgroup image isindex keygen listing marquee menuitem multicol nextid nobr noembed noframes plaintext rb rtc search slot spacer xmp".split(
    " ",
  ),
  ...SURE_TAG_NAMES,
]);
const ROUGH_HIDDEN_SCAN_LIMIT = 1_000_000;
// The elements without content of their own (meta, link) need no removing: the
// tags are taken out with all others.
const INVISIBLE_ELEMENT_OPEN = new RegExp(
  `<(${[...REMOVED_TAGS, "dialog"].filter((name) => name !== "meta" && name !== "link").join("|")})\\b([^>]{0,2000})>`,
  "gi",
);
const RAW_TEXT_TAGS = new Set([
  "script",
  "style",
  "title",
  "iframe",
  "noframes",
  "noembed",
  "noscript",
]);
const VOID_TAGS = new Set(["br", "hr", "img", "input", "meta", "link", "wbr"]);
const HIDDEN_STYLE =
  /display\s*:\s*none|visibility\s*:\s*hidden|(?:font-size|opacity)\s*:\s*(?:0+(?:\.0*)?|\.0+)(?:[a-z]+|%)?(?![\w.%])/i;
const ATTRIBUTE = /([^\s=/"']+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"']+)))?/g;

type EmailText = Pick<ParsedMessage, "textHtml" | "textPlain" | "snippet">;

/** The body of an email as a reader sees it, for any AI. */
export function emailToContentForAI(
  email: EmailText,
  contentOptions?: EmailToContentOptions,
) {
  try {
    const { readable, hiddenText } = readableEmail(email);
    const content = readableText(emailToContent(readable, contentOptions));
    // A html part with nothing left in it gives way to the plain text part,
    // minus the text the html part hides.
    if (!readable.textHtml || !readable.textPlain) return content;
    const text = contentOptions?.includeImageAltText
      ? emailToContent(readable, {
          ...contentOptions,
          includeImageAltText: false,
          maxLength: 0,
        })
      : content;
    if (text.trim()) return content;
    return readableText(
      emailToContent(
        {
          ...readable,
          textHtml: undefined,
          snippet: "",
          textPlain: dropHiddenLines(readable.textPlain, hiddenText),
        },
        contentOptions,
      ),
    );
  } catch {
    return readableText(
      emailToContent(
        {
          textHtml: undefined,
          textPlain: email.textPlain || roughText(email.textHtml ?? ""),
          snippet: email.snippet,
        },
        contentOptions,
      ),
    );
  }
}

/**
 * The preview line of an email. When the body is at hand, text that a sender
 * hides on purpose is taken out of the preview too.
 */
export function readablePreview(email: EmailText): string {
  const snippet = readableText(email.snippet ?? "");
  if (!snippet || !email.textHtml) return snippet;

  try {
    const { html, hiddenText } = removeHiddenHtml(previewHtml(email.textHtml));
    if (hiddenText.length === 0) return snippet;
    const preview = dropHiddenPieces(snippet, hiddenText);
    if (preview === null) return snippet;
    return (
      preview ||
      emailToContent(
        { textHtml: html || EMPTY_HTML, textPlain: "", snippet: "" },
        { maxLength: PREVIEW_MAX_LENGTH },
      )
    );
  } catch {
    return snippet;
  }
}

/** A description that may be html, such as a calendar entry's, as a reader sees it. */
export function readableDescription(text: string): string {
  if (!hasHtmlTag(text)) return readableText(text);
  return emailToContentForAI(
    { textHtml: text, textPlain: "", snippet: "" },
    { maxLength: 0 },
  );
}

// A preview needs the style rules and the start of the page, not all of it:
// comments and scripts are left out, and the style blocks come first.
function previewHtml(source: string) {
  if (source.length <= PREVIEW_HTML_LENGTH) return source;
  const html = source.replace(DATA_URI, "data:");
  const lower = html.toLowerCase();
  let styles = "";
  let rest = "";
  let position = 0;
  const next = { comment: -2, script: -2, style: -2 };

  while (position < html.length && rest.length < PREVIEW_HTML_LENGTH) {
    next.comment = nextIndex(lower, "<!--", position, next.comment);
    next.script = nextIndex(lower, "<script", position, next.script);
    next.style = nextIndex(lower, "<style", position, next.style);
    const found = (Object.keys(next) as Array<keyof typeof next>)
      .filter((kind) => next[kind] !== -1)
      .sort((a, b) => next[a] - next[b])[0];
    if (!found) {
      rest += html.slice(position, position + PREVIEW_HTML_LENGTH);
      break;
    }
    const start = next[found];
    rest += html.slice(
      position,
      Math.min(start, position + PREVIEW_HTML_LENGTH),
    );

    if (found === "comment") {
      const end = lower.indexOf("-->", start + 2);
      position = end === -1 ? html.length : end + 3;
      continue;
    }
    const end = lower.indexOf(`</${found}`, start);
    const close = end === -1 ? -1 : lower.indexOf(">", end);
    if (close === -1) {
      // Never closed: the rest of the page is part of it.
      if (found === "style") {
        rest += html.slice(start, start + PREVIEW_HTML_LENGTH);
      }
      break;
    }
    if (found === "style" && styles.length < PREVIEW_STYLE_LENGTH) {
      styles += html.slice(start, close + 1);
    }
    position = close + 1;
  }
  return styles + rest.slice(0, PREVIEW_HTML_LENGTH);
}

// Searches again only when the last hit lies behind the position.
function nextIndex(text: string, search: string, from: number, last: number) {
  if (last === -1 || last >= from) return last;
  return text.indexOf(search, from);
}

// A name between angle brackets is a tag when html has a tag of that name and
// the name is not also an ordinary word, or it comes with an attribute or its
// closing tag.
function hasHtmlTag(text: string) {
  for (const match of text.matchAll(TAG_OR_COMMENT)) {
    const name = match[2]?.toLowerCase();
    if (!name) return true;
    if (!HTML_TAG_NAMES.has(name)) continue;
    if (SURE_TAG_NAMES.has(name) || match[1]) return true;
    if (match[3] && ATTRIBUTE_OF_TAG.test(match[3])) return true;
  }
  return false;
}

// A html part is read as text only when nothing in it can hide words from a
// reader: every bracket is a bare word like `<name>`.
function isPlainText(text: string) {
  if (hasHtmlTag(text)) return false;
  for (const match of text.matchAll(BRACKET_START)) {
    const name = /^<([a-z][a-z0-9]*)>$/i.exec(match[0])?.[1]?.toLowerCase();
    if (!name) return false;
  }
  return true;
}

// Null when the preview holds none of the hidden text.
function dropHiddenPieces(snippet: string, hiddenText: string[]) {
  const original = collapseSpaces(he.decode(snippet));
  let preview = original;

  for (const piece of hiddenText) {
    const text = collapseSpaces(readableText(piece));
    if (text.length < MIN_HIDDEN_PIECE_LENGTH) continue;

    const shown = stripEllipsis(preview);
    // A preview cut off inside the hidden line is hidden text all the way.
    if (shown.length >= MIN_HIDDEN_PIECE_LENGTH && text.startsWith(shown))
      return "";

    const spaced = Array.from(text.slice(0, 300).replace(/\s/g, ""))
      .map((char) => char.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
      .join("\\s*");
    preview = collapseSpaces(
      preview.replace(
        new RegExp(`(?<![\\p{L}\\p{N}])${spaced}(?![\\p{L}\\p{N}])`, "u"),
        " ",
      ),
    );

    const start = text.slice(0, 8);
    const index = preview.lastIndexOf(start);
    if (index !== -1 && text.startsWith(stripEllipsis(preview.slice(index)))) {
      preview = collapseSpaces(preview.slice(0, index));
    }
  }

  return preview === original ? null : preview;
}

// The lines of a plain text part that only repeat what the html part hides.
function dropHiddenLines(plain: string, hiddenText: string[]) {
  if (hiddenText.length === 0) return plain;
  const pieces = hiddenText
    .map(normalizeForMatch)
    .filter((piece) => piece.length >= MIN_MATCHED_LINE_LENGTH);
  const hidden = pieces.join(" ");
  return plain
    .split("\n")
    .filter((line) => {
      const text = normalizeForMatch(line.replace(LINK_IN_TEXT, " "));
      if (text.length < MIN_MATCHED_LINE_LENGTH) return true;
      return !(
        hidden.includes(text) ||
        pieces.some(
          (piece) => text.includes(piece) && piece.length * 2 >= text.length,
        )
      );
    })
    .join("\n");
}

function normalizeForMatch(text: string) {
  return he
    .decode(text)
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, "");
}

function stripEllipsis(text: string) {
  return text.replace(/\s*(?:…|\.{3})$/, "");
}

function collapseSpaces(text: string) {
  return text.replace(/\s+/g, " ").trim();
}

/**
 * Every string in a tool result, cleaned the same way. `dropKeys` removes
 * fields meant only for a screen; a string under one of `htmlKeys` is read as
 * html when it holds a tag.
 */
export function readableData<T>(
  value: T,
  options: { dropKeys?: string[]; htmlKeys?: string[] } = {},
): T {
  if (typeof value === "string") return readableText(value) as T;
  if (Array.isArray(value)) {
    return value.map((item) => readableData(item, options)) as T;
  }
  if (value && typeof value === "object" && isPlainObject(value)) {
    return Object.fromEntries(
      Object.entries(value)
        .filter(([key]) => !options.dropKeys?.includes(key))
        .map(([key, item]) => [
          key,
          options.htmlKeys?.includes(key)
            ? readableHtmlField(item, options)
            : readableData(item, options),
        ]),
    ) as T;
  }
  return value;
}

function readableHtmlField(
  value: unknown,
  options: { dropKeys?: string[]; htmlKeys?: string[] },
): unknown {
  if (typeof value === "string") return readableDescription(value);
  if (Array.isArray(value)) {
    return value.map((item) => readableHtmlField(item, options));
  }
  return readableData(value, options);
}

function isPlainObject(value: object) {
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function readableEmail(email: EmailText): {
  readable: EmailText;
  hiddenText: string[];
} {
  const snippet = email.snippet ? readableText(email.snippet) : email.snippet;
  const textPlain = email.textPlain
    ? readableText(email.textPlain)
    : email.textPlain;
  if (!email.textHtml) {
    return { readable: { ...email, textPlain, snippet }, hiddenText: [] };
  }
  if (isPlainText(email.textHtml)) {
    return {
      readable: {
        textHtml: undefined,
        textPlain: textPlain || readableText(he.decode(email.textHtml)),
        snippet,
      },
      hiddenText: [],
    };
  }

  try {
    const { html, hiddenText } = removeHiddenHtml(email.textHtml);
    return {
      readable: { textHtml: html || EMPTY_HTML, textPlain, snippet },
      hiddenText,
    };
  } catch {
    return {
      readable: {
        textHtml: undefined,
        textPlain: textPlain || roughText(email.textHtml),
        snippet,
      },
      hiddenText: [],
    };
  }
}

export function roughText(html: string) {
  const uncommented = html.replace(/<!--[\s\S]*?-->/g, " ");
  const visible =
    uncommented.length < ROUGH_HIDDEN_SCAN_LIMIT
      ? removeHiddenElements(removeInvisibleElements(uncommented))
      : uncommented;
  return readableText(visible.replace(/<[^>]{0,2000}>/g, " "));
}

// Every element whose content a browser does not show, and a dialog that is not
// open. One without an end takes the rest of the text with it.
function removeInvisibleElements(html: string) {
  const open = INVISIBLE_ELEMENT_OPEN;
  open.lastIndex = 0;
  let result = "";
  let kept = 0;
  const foreign = foreignRanges(html);
  let range = 0;
  let match = open.exec(html);
  while (match) {
    const name = match[1].toLowerCase();
    while (range < foreign.length && foreign[range][1] <= match.index) range++;
    // Only in svg and math does a slash close an element; elsewhere it counts
    // for nothing.
    const inForeign =
      range < foreign.length && foreign[range][0] <= match.index;
    const selfClosing = inForeign && match[2].trimEnd().endsWith("/");
    if (selfClosing || (name === "dialog" && isOpen(match[2]))) {
      match = open.exec(html);
      continue;
    }
    const end = endOfElement(html, name, open.lastIndex);
    result += `${html.slice(kept, match.index)} `;
    kept = end;
    open.lastIndex = end;
    match = open.exec(html);
  }
  return result + html.slice(kept);
}

function foreignRanges(html: string) {
  const ranges: [number, number][] = [];
  let depth = 0;
  let start = 0;
  for (const tag of html.matchAll(/<(\/?)(svg|math)\b[^>]{0,2000}>/gi)) {
    if (tag[1] === "/") {
      if (depth > 0 && --depth === 0)
        ranges.push([start, tag.index + tag[0].length]);
    } else if (!tag[0].endsWith("/>")) {
      if (depth === 0) start = tag.index;
      depth++;
    }
  }
  if (depth > 0) ranges.push([start, html.length]);
  return ranges;
}

function isOpen(attributes: string) {
  for (const match of attributes.matchAll(ATTRIBUTE))
    if (match[1].toLowerCase() === "open") return true;
  return false;
}

// Where an element ends. A head ends where the body starts and a ruby
// parenthesis at the next part of the ruby, when the end tag is left out.
function endOfElement(html: string, name: string, from: number) {
  if (RAW_TEXT_TAGS.has(name)) return closeOfRawText(html, name, from);
  if (name === "head")
    return endOfPart(html, /<\/head\s*>|(?=<body\b)/gi, from);
  if (name === "rp")
    return endOfPart(html, /<\/rp\s*>|(?=<r[tp]\b|<\/ruby\b)/gi, from);
  return findClosingTag(html, name, from);
}

function endOfPart(html: string, pattern: RegExp, from: number) {
  pattern.lastIndex = from;
  const match = pattern.exec(html);
  return match ? match.index + match[0].length : html.length;
}

function closeOfRawText(html: string, name: string, from: number) {
  const close = new RegExp(`</${name}\\s*>`, "gi");
  close.lastIndex = from;
  const match = close.exec(html);
  return match ? close.lastIndex : html.length;
}

function removeHiddenElements(html: string) {
  const open = /<([a-z][a-z0-9]*)\b([^>]{0,2000})>/gi;
  let result = "";
  let kept = 0;
  let match = open.exec(html);

  while (match) {
    if (hasHiddenAttribute(match[2])) {
      const end = VOID_TAGS.has(match[1].toLowerCase())
        ? open.lastIndex
        : findClosingTag(html, match[1], open.lastIndex);
      result += `${html.slice(kept, match.index)} `;
      kept = end;
      open.lastIndex = end;
    }
    match = open.exec(html);
  }
  return result + html.slice(kept);
}

function hasHiddenAttribute(attributes: string) {
  for (const match of attributes.matchAll(ATTRIBUTE)) {
    const name = match[1].toLowerCase();
    if (name === "hidden") return true;
    if (
      name === "style" &&
      HIDDEN_STYLE.test(match[2] ?? match[3] ?? match[4] ?? "")
    )
      return true;
  }
  return false;
}

function findClosingTag(html: string, name: string, from: number) {
  const tag = new RegExp(`<(/?)${name}\\b[^>]*>`, "gi");
  tag.lastIndex = from;
  let depth = 1;
  let match = tag.exec(html);
  while (match) {
    if (match[1]) depth--;
    else if (!match[0].endsWith("/>")) depth++;
    if (depth === 0) return tag.lastIndex;
    match = tag.exec(html);
  }
  return html.length;
}

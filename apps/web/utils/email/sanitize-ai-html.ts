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
  "code",
  "pre",
  "s",
  "sup",
  "sub",
]);
const DIRECTION_TAGS = new Set([
  "p",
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
  "pre",
  "table",
  "thead",
  "tbody",
  "tfoot",
  "tr",
  "th",
  "td",
  "caption",
]);
const DIRECTIONS = new Set(["rtl", "ltr", "auto"]);
const VOID_TAGS = new Set(["br"]);
const PICTURE_TAGS = new Set(["img", "image"]);
const DROPPED_WITH_CONTENT = new Set([
  "script",
  "style",
  "template",
  "title",
  "iframe",
]);
// Dropping these would run the text before and after them together.
const BREAK_TAGS = new Set([
  "div",
  "section",
  "article",
  "aside",
  "header",
  "footer",
  "main",
  "nav",
  "address",
  "figure",
  "figcaption",
  "dl",
  "dt",
  "dd",
  "form",
  "fieldset",
  "details",
  "summary",
]);
const BREAK = "<br>";
const BLOCK_END = /(<br>|<\/(p|li|ul|ol|h[1-6]|blockquote|table)>)$/;
const TABLE_PART_TAGS = new Set([
  "thead",
  "tbody",
  "tfoot",
  "tr",
  "th",
  "td",
  "caption",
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
  // Pieces of output, so a link without text is dropped by shortening the list.
  const output: string[] = [];
  // Counts the pieces of text written so far that show something.
  let visibleTexts = 0;
  const closers: {
    text: string;
    ends?: "table" | "list";
    // Where a link starts in the output and how much text was visible then.
    link?: { start: number; visibleTexts: number };
  }[] = [];
  const open = { table: 0, list: 0 };
  const stack: { nodes: AnyNode[]; index: number }[] = [
    { nodes: root.children, index: 0 },
  ];

  while (stack.length) {
    const frame = stack[stack.length - 1];
    const node = frame.nodes[frame.index++];

    if (!node) {
      stack.pop();
      const closer = closers.pop();
      if (closer?.ends) open[closer.ends]--;
      if (closer?.link) {
        if (visibleTexts > closer.link.visibleTexts) output.push(closer.text);
        else output.length = closer.link.start;
      } else if (closer?.text === BREAK) {
        if (needsBreak(output)) output.push(BREAK);
      } else if (closer?.text) {
        output.push(closer.text);
      }
      continue;
    }

    if (node.type === "text") {
      writeText(node.data);
      continue;
    }

    if (node.type !== "tag") continue;

    const tag = node.name.toLowerCase();

    if (PICTURE_TAGS.has(tag) || isImageInput(tag, node.attribs)) {
      writeText(node.attribs.alt ?? "");
      continue;
    }

    if (DROPPED_WITH_CONTENT.has(tag)) continue;

    if (tag === "hr") {
      if (needsBreak(output)) output.push(BREAK);
      continue;
    }

    let closer: (typeof closers)[number] = {
      text: BREAK_TAGS.has(tag) ? BREAK : "",
    };
    if (isKept(tag, open)) {
      const attributes = keptAttributes(tag, node.attribs);
      if (tag === "a" && attributes === null) {
        // A link without a usable address is its text.
      } else if (VOID_TAGS.has(tag)) {
        output.push(`<${tag}>`);
        continue;
      } else {
        closer = { text: `</${tag}>` };
        if (tag === "a") closer.link = { start: output.length, visibleTexts };
        output.push(`<${tag}${attributes}>`);
        if (tag === "table") closer.ends = "table";
        if (tag === "ul" || tag === "ol") closer.ends = "list";
        if (closer.ends) open[closer.ends]++;
      }
    }

    closers.push(closer);
    stack.push({ nodes: node.children, index: 0 });
  }

  return output.join("");

  function writeText(text: string) {
    if (!text) return;
    if (text.trim() !== "") visibleTexts++;
    output.push(escapeText(text));
  }
}

function needsBreak(output: string[]) {
  return output.length > 0 && !BLOCK_END.test(output[output.length - 1]);
}

// Parts of a table or a list only mean something inside one, and next to
// someone else's table they would join it.
function isKept(tag: string, open: { table: number; list: number }) {
  if (!KEPT_TAGS.has(tag)) return false;
  if (TABLE_PART_TAGS.has(tag)) return open.table > 0;
  if (tag === "li") return open.list > 0;
  return true;
}

function isImageInput(tag: string, attribs: Record<string, string>) {
  return tag === "input" && attribs.type?.trim().toLowerCase() === "image";
}

function keptAttributes(tag: string, attribs: Record<string, string>) {
  if (tag === "a") {
    const href = safeHref(attribs.href);
    return href ? ` href="${escapeAttribute(href)}"` : null;
  }
  let attributes = "";
  if (tag === "td" || tag === "th") {
    attributes = ["colspan", "rowspan"]
      .filter((name) => /^\d{1,3}$/.test(attribs[name] ?? ""))
      .map((name) => ` ${name}="${attribs[name]}"`)
      .join("");
  }
  const direction = attribs.dir?.trim().toLowerCase();
  if (DIRECTION_TAGS.has(tag) && direction && DIRECTIONS.has(direction)) {
    attributes += ` dir="${direction}"`;
  }
  return attributes;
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

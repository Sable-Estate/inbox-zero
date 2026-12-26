import { Parser } from "htmlparser2";
import {
  cssLoadsByItself,
  withoutLoadingDeclarations,
} from "@/utils/email/loading-css";

type Edit = { start: number; end: number; text: string };
type Comment = { start: number; end: number };
type BrowserComment = Comment & {
  ended: boolean;
};
type OpenElement = {
  name: string;
  start: number;
  // Where the parser says the tag starts: a closing tag of an element with no
  // content reports the same place.
  reportedStart: number;
  openEnd: number;
  removed: boolean;
  closeWithTag: boolean;
  style: string[] | null;
};

const REMOVED_TAGS = new Set([
  "source",
  "track",
  "video",
  "audio",
  "svg",
  "math",
  "object",
  "embed",
  "iframe",
  "link",
]);
// Elements whose content a browser reads as text, up to their closing tag.
const RAW_TEXT_TAGS = new Set([
  "script",
  "style",
  "title",
  "textarea",
  "xmp",
  "iframe",
  "noembed",
  "noframes",
  "noscript",
]);
const LOADING_ATTRIBUTES = new Set([
  "src",
  "srcset",
  "poster",
  "background",
  "ping",
]);

/**
 * Takes out of an HTML body what a browser loads by itself: a picture shows as
 * its alt text, and the elements and attributes that fetch an address go.
 * Everything else stays letter for letter; a body with none of it comes back as
 * the same string.
 */
export function removeLoadingHtml(html: string): string {
  let current = html;
  // Taking something out can join the text around it into new markup.
  for (;;) {
    const next = removeLoadingHtmlOnce(current);
    if (next === current) return current;
    current = next;
  }
}

function removeLoadingHtmlOnce(html: string): string {
  const edits: Edit[] = [];
  const parserComments: Comment[] = [];
  const stack: OpenElement[] = [];
  let attributeEdits: Edit[] = [];
  let tagStart = 0;
  let ended = false;
  // Index in `stack` of the element being removed; what is inside it is skipped.
  let removedAt = -1;

  const parser: Parser = new Parser({
    onopentagname() {
      // The parser reports the end of the name; the tag starts at the `<` before it.
      tagStart = html.lastIndexOf("<", parser.endIndex - 1);
      attributeEdits = [];
    },
    onattribute(name, value) {
      if (removedAt !== -1) return;
      // `endIndex` of an attribute is the position after it.
      const start = withLeadingSpace(html, parser.startIndex);
      const end = parser.endIndex;
      if (LOADING_ATTRIBUTES.has(name)) {
        attributeEdits.push({ start, end, text: separator(html, end) });
      } else if (name === "style") {
        const kept = withoutLoadingDeclarations(value);
        if (kept !== value) {
          attributeEdits.push({
            start,
            end,
            text: kept.trim()
              ? ` style="${escapeAttribute(kept)}"${separator(html, end)}`
              : separator(html, end),
          });
        }
      }
    },
    onopentag(name, attributes) {
      const start = tagStart;
      const openEnd = parser.endIndex + 1;
      const element: OpenElement = {
        name,
        start,
        reportedStart: parser.startIndex,
        openEnd,
        removed: false,
        closeWithTag: false,
        style: null,
      };
      stack.push(element);
      if (removedAt !== -1) return;

      if (
        name === "img" ||
        name === "image" ||
        isImageInput(name, attributes)
      ) {
        edits.push({ start, end: openEnd, text: altText(attributes.alt) });
        return;
      }
      if (isRemoved(name, attributes)) {
        element.removed = true;
        removedAt = stack.length - 1;
        return;
      }
      edits.push(...attributeEdits);
      if (name === "picture") {
        edits.push({ start, end: openEnd, text: "" });
        element.closeWithTag = true;
      } else if (name === "style") {
        element.style = [];
      }
    },
    oncomment() {
      parserComments.push({
        start: parser.startIndex,
        end: parser.endIndex + 1,
      });
    },
    onprocessinginstruction(name) {
      if (name === "!doctype") return;
      parserComments.push({
        start: parser.startIndex,
        end: parser.endIndex + 1,
      });
    },
    ontext(text) {
      const element = stack[stack.length - 1];
      if (element?.style && removedAt === -1) element.style.push(text);
    },
    onclosetag(_name, implied) {
      const element = stack.pop();
      if (!element) return;
      const closedByTag = !implied;
      const closeStart = html.lastIndexOf("<", parser.endIndex - 1);
      const closeEnd = closedByTag ? tagEnd(html, parser.endIndex) : closeStart;
      let end: number;
      if (parser.startIndex === element.reportedStart) end = element.openEnd;
      else if (ended) end = html.length;
      else end = closedByTag ? closeEnd : closeStart;

      if (element.removed) {
        removedAt = -1;
        edits.push({ start: element.start, end, text: "" });
      } else if (removedAt === -1) {
        if (element.style && cssLoadsByItself(element.style.join(""))) {
          edits.push({ start: element.start, end, text: "" });
        } else if (element.closeWithTag && closedByTag) {
          edits.push({ start: closeStart, end: closeEnd, text: "" });
        }
      }
    },
  });
  keepOpenElementsTopLast(parser);
  parser.write(html);
  ended = true;
  parser.end();

  edits.push(...commentEdits(html, findBrowserComments(html), parserComments));
  if (!edits.length) return html;

  edits.sort((a, b) => a.start - b.start || b.end - a.end);
  const parts: string[] = [];
  let position = 0;
  for (const edit of edits) {
    if (edit.start < position) continue;
    parts.push(html.slice(position, edit.start), edit.text);
    position = edit.end;
  }
  parts.push(html.slice(position));
  return parts.join("");
}

function isImageInput(name: string, attributes: Record<string, string>) {
  return name === "input" && attributes.type?.trim().toLowerCase() === "image";
}

function isRemoved(name: string, attributes: Record<string, string>) {
  if (REMOVED_TAGS.has(name)) return true;
  return (
    name === "meta" &&
    attributes["http-equiv"]?.trim().toLowerCase() === "refresh"
  );
}

function altText(alt: string | undefined) {
  if (!alt?.trim()) return "";
  return alt.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function tagEnd(html: string, from: number) {
  const close = html.indexOf(">", from);
  return close === -1 ? html.length : close + 1;
}

// Taking out an attribute must not join what is before it to what follows.
function separator(html: string, end: number) {
  return /[\s/>]/.test(html[end] ?? ">") ? "" : " ";
}

function withLeadingSpace(html: string, start: number) {
  let at = start;
  while (at > 0 && /\s/.test(html[at - 1])) at--;
  return at;
}

function escapeAttribute(text: string) {
  return text.replace(/&/g, "&amp;").replace(/"/g, "&quot;");
}

// A comment stays when the browser and the parser read it to the same place and
// nothing in it loads; the others go as a whole, over the longer of the two.
function commentEdits(
  html: string,
  browserComments: BrowserComment[],
  parserComments: Comment[],
) {
  const edits: Edit[] = [];
  const parserEnds = new Map(parserComments.map((c) => [c.start, c.end]));
  const browserStarts = new Set<number>();
  for (const comment of browserComments) {
    browserStarts.add(comment.start);
    const parserEnd = parserEnds.get(comment.start);
    const end = Math.max(comment.end, parserEnd ?? 0);
    if (
      !comment.ended ||
      parserEnd !== comment.end ||
      conditionalCommentLoads(html.slice(comment.start, comment.end))
    ) {
      edits.push({ start: comment.start, end, text: "" });
    }
  }
  for (const comment of parserComments) {
    if (!browserStarts.has(comment.start)) {
      edits.push({ start: comment.start, end: comment.end, text: "" });
    }
  }
  return edits;
}

function conditionalCommentLoads(comment: string) {
  let content: string;
  if (/^<!--\[if/i.test(comment)) {
    const afterCondition = comment.indexOf("]>");
    content = (afterCondition === -1 ? "" : comment.slice(afterCondition + 2))
      .replace(/(?:--!?>)$/, "")
      .replace(/<!\[endif\]\s*$/i, "");
  } else if (/^<!\[if/i.test(comment)) {
    content = comment.slice(2);
  } else {
    return false;
  }
  return removeLoadingHtml(content) !== content;
}

// Finds comments the way the HTML standard reads them: text of a raw text
// element, and attribute values, hold none.
function findBrowserComments(html: string) {
  const comments: BrowserComment[] = [];
  const find = createFinder(html);
  let foreign = false;
  let at = 0;
  while (at < html.length) {
    const start = html.indexOf("<", at);
    if (start === -1) break;
    const next = html[start + 1];
    if (next === "!") {
      if (html.startsWith("--", start + 2)) {
        comments.push(readComment(html, start, find));
        at = comments[comments.length - 1].end;
      } else if (/^doctype/i.test(html.slice(start + 2, start + 9))) {
        at = afterGreaterThan(html, start + 2);
      } else {
        const comment = readBogusComment(html, start);
        // Inside svg and math a browser reads a CDATA section up to `]]>`.
        if (foreign && html.startsWith("[CDATA[", start + 2)) {
          const close = find("]]>", start);
          comment.end = Math.max(
            comment.end,
            close === -1 ? html.length : close + 3,
          );
          comment.ended = false;
        }
        comments.push(comment);
        at = comment.end;
      }
    } else if (next === "?") {
      const comment = readBogusComment(html, start);
      comments.push(comment);
      at = comment.end;
    } else if (next === "/") {
      const afterSlash = html[start + 2];
      if (afterSlash === undefined) break;
      if (isLetter(afterSlash)) {
        const end = readTagEnd(html, start + 2);
        if (end === -1) break;
        at = end;
      } else if (afterSlash === ">") {
        at = start + 3;
      } else {
        const comment = readBogusComment(html, start);
        comments.push(comment);
        at = comment.end;
      }
    } else if (next !== undefined && isLetter(next)) {
      const end = readTagEnd(html, start + 1);
      if (end === -1) break;
      const name = tagNameAt(html, start + 1);
      if (name === "svg" || name === "math") foreign = true;
      if (name === "plaintext") break;
      at = RAW_TEXT_TAGS.has(name) ? rawTextEnd(html, name, end) : end;
    } else {
      at = start + 1;
    }
  }
  return comments;
}

function readComment(
  html: string,
  start: number,
  find: Finder,
): BrowserComment {
  const from = start + 4;
  if (html[from] === ">") return { start, end: from + 1, ended: true };
  if (html.startsWith("->", from)) {
    return { start, end: from + 2, ended: true };
  }
  const dashes = find("-->", from);
  const bang = find("--!>", from);
  if (dashes === -1 && bang === -1) {
    return { start, end: html.length, ended: false };
  }
  if (bang !== -1 && (dashes === -1 || bang < dashes)) {
    return { start, end: bang + 4, ended: true };
  }
  return { start, end: dashes + 3, ended: true };
}

function readBogusComment(html: string, start: number): BrowserComment {
  const close = html.indexOf(">", start + 2);
  return {
    start,
    end: close === -1 ? html.length : close + 1,
    ended: close !== -1,
  };
}

type Finder = (needle: string, from: number) => number;

// Searches that start further on each time cost one pass over the text in all.
function createFinder(html: string): Finder {
  const found = new Map<string, number>();
  return (needle, from) => {
    const last = found.get(needle);
    if (last === -1 || (last !== undefined && last >= from)) return last;
    const at = html.indexOf(needle, from);
    found.set(needle, at);
    return at;
  };
}

function afterGreaterThan(html: string, from: number) {
  const close = html.indexOf(">", from);
  return close === -1 ? html.length : close + 1;
}

// Reads a tag from its name to the `>` that ends it, quoted values included;
// -1 when the text ends first.
function readTagEnd(html: string, nameStart: number) {
  let at = nameStart;
  while (at < html.length && !/[\t\n\f\r />]/.test(html[at])) at++;
  for (;;) {
    while (at < html.length && /[\t\n\f\r /]/.test(html[at])) at++;
    if (at >= html.length) return -1;
    if (html[at] === ">") return at + 1;
    at++;
    while (at < html.length && !/[\t\n\f\r />=]/.test(html[at])) at++;
    while (at < html.length && /[\t\n\f\r]/.test(html[at])) at++;
    if (html[at] !== "=") continue;
    at++;
    while (at < html.length && /[\t\n\f\r]/.test(html[at])) at++;
    const quote = html[at];
    if (quote === '"' || quote === "'") {
      const close = html.indexOf(quote, at + 1);
      if (close === -1) return -1;
      at = close + 1;
    } else {
      while (at < html.length && !/[\t\n\f\r >]/.test(html[at])) at++;
    }
  }
}

function tagNameAt(html: string, nameStart: number) {
  let at = nameStart;
  while (at < html.length && !/[\t\n\f\r />]/.test(html[at])) at++;
  return html.slice(nameStart, at).replace(/[A-Z]/g, (c) => c.toLowerCase());
}

function rawTextEnd(html: string, name: string, from: number) {
  let at = html.indexOf("</", from);
  while (at !== -1) {
    const candidate = html.slice(at + 2, at + 2 + name.length);
    if (
      candidate.replace(/[A-Z]/g, (c) => c.toLowerCase()) === name &&
      /[\t\n\f\r />]/.test(html[at + 2 + name.length] ?? "")
    ) {
      return at;
    }
    at = html.indexOf("</", at + 2);
  }
  return html.length;
}

function isLetter(char: string) {
  return /[a-zA-Z]/.test(char);
}

// The parser reads its open elements with the top first, as an array it shifts
// and unshifts; these keep them with the top last so a deep tree costs the same
// for each element as a shallow one.
function keepOpenElementsTopLast(parser: Parser) {
  const internals = parser as unknown as {
    stack: string[];
    foreignContext: boolean[];
  };
  internals.stack = topFirstView<string>(true);
  internals.foreignContext = topFirstView<boolean>(false);
  internals.foreignContext.unshift(false);
}

function topFirstView<T>(countItems: boolean): T[] {
  const items: T[] = [];
  const counts = new Map<T, number>();
  return new Proxy(items, {
    get(target, property) {
      if (property === "shift") {
        return () => {
          const item = target.pop();
          if (countItems && item !== undefined) {
            counts.set(item, (counts.get(item) ?? 1) - 1);
          }
          return item;
        };
      }
      if (property === "unshift") {
        return (item: T) => {
          if (countItems) counts.set(item, (counts.get(item) ?? 0) + 1);
          return target.push(item);
        };
      }
      if (property === "indexOf") {
        return (item: T) =>
          counts.get(item) ? target.length - 1 - target.lastIndexOf(item) : -1;
      }
      if (typeof property === "string" && /^\d+$/.test(property)) {
        return target[target.length - 1 - Number(property)];
      }
      return Reflect.get(target, property);
    },
  });
}

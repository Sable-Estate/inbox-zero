import { Parser } from "htmlparser2";
import {
  cssLoadsByItself,
  withoutLoadingDeclarations,
} from "@/utils/email/loading-css";

type Edit = { start: number; end: number; text: string };
type Comment = { start: number; end: number };
type TextRegion = Comment & {
  // Whether the parser gets it blank: some a browser reads as markup after a
  // select, so the parser reads them as they are and each is also cleaned alone.
  blank: boolean;
  afterSelect: boolean;
};
type Context = {
  depth: number;
  afterSelect: boolean;
  // Only report what loads: no comment is judged and no markup is repaired.
  loadingOnly: boolean;
};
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
// Raw text for a browser, markup for the parser.
const MARKUP_AS_TEXT_TAGS = new Set(["xmp", "noembed", "noframes", "noscript"]);
const PARSER_RAW_TEXT_TAGS = new Set(["script", "style", "title", "textarea"]);
const MAX_TEXT_DEPTH = 3;
const START: Context = { depth: 0, afterSelect: false, loadingOnly: false };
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
export function removeLoadingHtml(html: string, inside = START): string {
  let current = html;
  // Taking something out can join the text around it into new markup.
  for (;;) {
    const next = removeLoadingHtmlOnce(current, inside);
    if (next === current) return current;
    current = next;
  }
}

// A browser with scripts on reads what is in noscript as text, and one with
// them off as markup, so both readings are cleaned.
function removeLoadingHtmlOnce(html: string, inside: Context): string {
  const edits = loadingEdits(html, inside, true);
  if (/<noscript/i.test(html)) {
    for (const edit of loadingEdits(html, inside, false)) edits.push(edit);
  }
  if (!edits.length) return html;

  edits.sort((a, b) => a.start - b.start || b.end - a.end);
  const parts: string[] = [];
  let position = 0;
  for (const edit of edits) {
    if (edit.start < position) continue;
    // A `<` left in front of a removed tag must not join what follows it.
    const joins = edit.start > position && html[edit.start - 1] === "<";
    parts.push(
      html.slice(position, joins ? edit.start - 1 : edit.start),
      joins ? "&lt;" : "",
      edit.text,
    );
    position = edit.end;
  }
  parts.push(html.slice(position));
  return parts.join("");
}

function loadingEdits(
  html: string,
  inside: Context,
  scripting: boolean,
): Edit[] {
  const {
    comments: browserComments,
    textRegions,
    unevenTags,
  } = scanBrowserText(html, inside.afterSelect, scripting);
  // The parser reads these as markup and a browser reads them as text, so it
  // gets them blank and each is cleaned as a body of its own.
  const text = blank(html, textRegions);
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
      tagStart = text.lastIndexOf("<", parser.endIndex - 1);
      attributeEdits = [];
    },
    onattribute(name, value) {
      if (removedAt !== -1) return;
      // `endIndex` of an attribute is the position after it.
      const start = withLeadingSpace(text, parser.startIndex);
      const end = parser.endIndex;
      if (LOADING_ATTRIBUTES.has(name)) {
        attributeEdits.push({ start, end, text: separator(text, end) });
      } else if (name === "style") {
        const kept = withoutLoadingDeclarations(value);
        if (kept !== value) {
          attributeEdits.push({
            start,
            end,
            text: kept.trim()
              ? ` style="${escapeAttribute(kept)}"${separator(text, end)}`
              : separator(text, end),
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
      for (const edit of attributeEdits) edits.push(edit);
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
      const closeStart = ended
        ? text.length
        : text.lastIndexOf("<", parser.endIndex - 1);
      const closeEnd = closedByTag ? tagEnd(text, parser.endIndex) : closeStart;
      let end: number;
      if (parser.startIndex === element.reportedStart) end = element.openEnd;
      else if (ended) end = text.length;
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
  parser.write(text);
  ended = true;
  parser.end();

  if (!inside.loadingOnly) {
    for (const edit of commentEdits(
      html,
      browserComments,
      parserComments,
      inside,
    )) {
      edits.push(edit);
    }
    for (const tag of unevenTags) edits.push({ ...tag, text: "" });
  }
  for (const region of textRegions) {
    const content = html.slice(region.start, region.end);
    const cleaned =
      inside.depth >= MAX_TEXT_DEPTH
        ? deepText(content)
        : removeLoadingHtml(content, {
            depth: inside.depth + 1,
            afterSelect: region.afterSelect,
            loadingOnly: false,
          });
    if (cleaned !== content) {
      edits.push({ start: region.start, end: region.end, text: cleaned });
    }
  }
  return edits;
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
  inside: Context,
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
      ((html.startsWith("<!--[", comment.start) ||
        html.startsWith("<![", comment.start)) &&
        conditionalCommentLoads(html.slice(comment.start, comment.end), inside))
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

function conditionalCommentLoads(comment: string, inside: Context) {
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
  if (inside.depth >= MAX_TEXT_DEPTH) return content.includes("<");
  const within = { ...inside, depth: inside.depth + 1, loadingOnly: true };
  return (
    loadingEdits(content, within, true).length > 0 ||
    loadingEdits(content, within, false).length > 0
  );
}

// Finds comments the way the HTML standard reads them: text of a raw text
// element, and attribute values, hold none.
function scanBrowserText(
  html: string,
  startsAfterSelect: boolean,
  scripting: boolean,
) {
  const comments: BrowserComment[] = [];
  const textRegions: TextRegion[] = [];
  const unevenTags: Comment[] = [];
  let afterSelect = startsAfterSelect;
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
        // The parser ends a closing tag at the first `>`, quoted or not.
        const parserEnd = afterGreaterThan(html, start + 2);
        if (parserEnd !== end) {
          unevenTags.push({ start, end: Math.max(end, parserEnd) });
        }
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
      if (name === "select" || name === "frameset") afterSelect = true;
      if (name === "plaintext") {
        textRegions.push({
          start: end,
          end: html.length,
          blank: true,
          afterSelect,
        });
        break;
      }
      if (RAW_TEXT_TAGS.has(name) && (scripting || name !== "noscript")) {
        const parserReads = PARSER_RAW_TEXT_TAGS.has(name);
        at =
          name === "script"
            ? scriptTextEnd(html, end, find)
            : rawTextEnd(html, name, end, true);
        const parserEnd = parserReads ? rawTextEnd(html, name, end, false) : at;
        if (parserReads && (html[end - 2] === "/" || parserEnd !== at)) {
          // The element ends in different places, so it goes as a whole.
          const closeEnd =
            at >= html.length ? html.length : afterTag(html, at + 2);
          unevenTags.push({ start, end: closeEnd });
          at = closeEnd;
        } else if (MARKUP_AS_TEXT_TAGS.has(name)) {
          textRegions.push({ start: end, end: at, blank: true, afterSelect });
        } else if (afterSelect && (name === "style" || name === "title")) {
          textRegions.push({ start: end, end: at, blank: false, afterSelect });
        }
      } else {
        at = end;
      }
    } else {
      at = start + 1;
    }
  }
  return { comments, textRegions, unevenTags };
}

function deepText(content: string) {
  return content.includes("<") ? "" : content;
}

function blank(html: string, regions: TextRegion[]) {
  if (!regions.length) return html;
  let text = "";
  let position = 0;
  for (const region of regions) {
    if (!region.blank) continue;
    text += html.slice(position, region.start);
    text += " ".repeat(region.end - region.start);
    position = region.end;
  }
  return text + html.slice(position);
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

// Where the closing tag of a raw text element starts; the parser needs a space
// or `>` after its name, a browser also accepts `/`.
function rawTextEnd(
  html: string,
  name: string,
  from: number,
  slashEnds: boolean,
) {
  let at = html.indexOf("</", from);
  while (at !== -1) {
    if (endsWithName(html, at + 2, name, slashEnds)) return at;
    at = html.indexOf("</", at + 2);
  }
  return html.length;
}

function endsWithName(
  html: string,
  at: number,
  name: string,
  slashEnds: boolean,
) {
  const candidate = html.slice(at, at + name.length);
  if (candidate.replace(/[A-Z]/g, (c) => c.toLowerCase()) !== name) {
    return false;
  }
  const after = html[at + name.length] ?? "";
  return (slashEnds ? /[\t\n\f\r />]/ : /[\t\n\f\r >]/).test(after);
}

// A script that opens a comment and then a script inside it ends at the second
// closing tag.
function scriptTextEnd(html: string, from: number, find: Finder) {
  let state: "data" | "escaped" | "double" = "data";
  let at = from;
  for (;;) {
    const lt = html.indexOf("<", at);
    if (lt === -1) return html.length;
    if (state !== "data") {
      const dashes = find("-->", at);
      if (dashes !== -1 && dashes < lt) {
        state = "data";
        at = dashes + 3;
        continue;
      }
    }
    if (
      html.startsWith("</", lt) &&
      endsWithName(html, lt + 2, "script", true)
    ) {
      if (state !== "double") return lt;
      state = "escaped";
      at = lt + 8;
    } else if (state === "data" && html.startsWith("<!--", lt)) {
      at = lt + 4;
      if (html[at] === ">") at += 1;
      else if (html.startsWith("->", at)) at += 2;
      else state = "escaped";
    } else if (
      state === "escaped" &&
      endsWithName(html, lt + 1, "script", true)
    ) {
      state = "double";
      at = lt + 7;
    } else {
      at = lt + 1;
    }
  }
}

function afterTag(html: string, nameStart: number) {
  const end = readTagEnd(html, nameStart);
  return end === -1 ? html.length : end;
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

import { Parser } from "htmlparser2";
import {
  cssLoadsByItself,
  withoutLoadingDeclarations,
} from "@/utils/email/loading-css";

type Edit = { start: number; end: number; text: string };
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
  "object",
  "embed",
  "iframe",
  "link",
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
  const edits: Edit[] = [];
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
  parser.write(html);
  ended = true;
  parser.end();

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

import * as he from "he";
import { emailToContent, type EmailToContentOptions } from "@/utils/mail";
import {
  MIN_HIDDEN_PIECE_LENGTH,
  removeHiddenHtml,
} from "@/utils/ai/hidden-html";
import { readableText } from "@/utils/ai/readable-text";
import type { ParsedMessage } from "@/utils/types";

const PREVIEW_MAX_LENGTH = 200;
const EMPTY_HTML = "<p></p>";
const HTML_TAG =
  /<\/?(?:p|div|br|span|a|b|i|u|em|strong|ul|ol|li|table|tr|td|th|h[1-6]|html|body|head|style|font|img|hr|blockquote|pre|center)\b[^>]*>/i;
const ROUGH_HIDDEN_SCAN_LIMIT = 1_000_000;
const VOID_TAGS = new Set(["br", "hr", "img", "input", "meta", "link", "wbr"]);
const HIDDEN_ATTRIBUTES =
  /\shidden\b|display\s*:\s*none|visibility\s*:\s*hidden|font-size\s*:\s*0|opacity\s*:\s*0/i;

type EmailText = Pick<ParsedMessage, "textHtml" | "textPlain" | "snippet">;

/** The body of an email as a reader sees it, for any AI. */
export function emailToContentForAI(
  email: EmailText,
  contentOptions?: EmailToContentOptions,
) {
  try {
    return readableText(emailToContent(readableEmail(email), contentOptions));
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
    const { html, hiddenText } = removeHiddenHtml(email.textHtml);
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
  if (!HTML_TAG.test(text)) return readableText(text);
  return emailToContentForAI(
    { textHtml: text, textPlain: "", snippet: "" },
    { maxLength: 0 },
  );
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

function stripEllipsis(text: string) {
  return text.replace(/\s*(?:…|\.{3})$/, "");
}

function collapseSpaces(text: string) {
  return text.replace(/\s+/g, " ").trim();
}

/**
 * Every string in a tool result, cleaned the same way. `dropKeys` removes
 * fields meant only for a screen.
 */
export function readableData<T>(
  value: T,
  { dropKeys }: { dropKeys?: string[] } = {},
): T {
  if (typeof value === "string") return readableText(value) as T;
  if (Array.isArray(value)) {
    return value.map((item) => readableData(item, { dropKeys })) as T;
  }
  if (value && typeof value === "object" && isPlainObject(value)) {
    return Object.fromEntries(
      Object.entries(value)
        .filter(([key]) => !dropKeys?.includes(key))
        .map(([key, item]) => [key, readableData(item, { dropKeys })]),
    ) as T;
  }
  return value;
}

function isPlainObject(value: object) {
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function readableEmail(email: EmailText): EmailText {
  const snippet = email.snippet ? readableText(email.snippet) : email.snippet;
  const textPlain = email.textPlain
    ? readableText(email.textPlain)
    : email.textPlain;
  if (!email.textHtml) return { ...email, textPlain, snippet };

  try {
    return {
      textHtml: removeHiddenHtml(email.textHtml).html || EMPTY_HTML,
      textPlain,
      snippet,
    };
  } catch {
    return {
      textHtml: undefined,
      textPlain: textPlain || roughText(email.textHtml),
      snippet,
    };
  }
}

function roughText(html: string) {
  const text = html
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/<(script|style|head|template)\b[\s\S]*?<\/\1\s*>/gi, " ");
  const visible =
    text.length < ROUGH_HIDDEN_SCAN_LIMIT ? removeHiddenElements(text) : text;
  return readableText(visible.replace(/<[^>]*>/g, " "));
}

function removeHiddenElements(html: string) {
  const open = /<([a-z][a-z0-9]*)\b([^>]{0,2000})>/gi;
  let result = "";
  let kept = 0;
  let match = open.exec(html);

  while (match) {
    if (HIDDEN_ATTRIBUTES.test(match[2])) {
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

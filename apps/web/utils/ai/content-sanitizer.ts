import { emailToContent, type EmailToContentOptions } from "@/utils/mail";
import { removeHiddenHtml } from "@/utils/ai/hidden-html";
import { readableText } from "@/utils/ai/readable-text";
import type { ParsedMessage } from "@/utils/types";

const PREVIEW_MAX_LENGTH = 200;

type EmailText = Pick<ParsedMessage, "textHtml" | "textPlain" | "snippet">;

/** The body of an email as a reader sees it, for any AI. */
export function emailToContentForAI(
  email: EmailText,
  contentOptions?: EmailToContentOptions,
) {
  return readableText(emailToContent(readableEmail(email), contentOptions));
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
    const preview = dropHiddenPieces(snippet, hiddenText);
    if (preview === snippet) return snippet;
    return (
      preview ||
      emailToContent(
        { textHtml: html, textPlain: "", snippet: "" },
        { maxLength: PREVIEW_MAX_LENGTH },
      )
    );
  } catch {
    return snippet;
  }
}

function dropHiddenPieces(snippet: string, hiddenText: string[]) {
  let preview = collapseSpaces(snippet);
  for (const piece of hiddenText.map((text) =>
    collapseSpaces(readableText(text)),
  )) {
    if (piece.length < 3) continue;
    // A preview cut off inside the hidden line is hidden text all the way.
    if (piece.startsWith(preview)) return "";
    preview = collapseSpaces(preview.replace(piece, " "));
  }
  return preview;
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
      textHtml: removeHiddenHtml(email.textHtml).html,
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
  return readableText(
    html
      .replace(/<!--[\s\S]*?-->/g, " ")
      .replace(/<(script|style|head|template)[\s\S]*?<\/\1\s*>/gi, " ")
      .replace(/<[^>]*>/g, " "),
  );
}

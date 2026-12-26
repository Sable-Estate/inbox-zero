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
 * The preview line of an email. With a body at hand the preview comes from
 * what a reader sees, so a line a sender hides on purpose is not in it.
 */
export function readablePreview(email: EmailText): string {
  if (email.textHtml || email.textPlain) {
    return emailToContentForAI(
      { ...email, snippet: "" },
      { maxLength: PREVIEW_MAX_LENGTH },
    );
  }
  return readableText(email.snippet ?? "");
}

function readableEmail(email: EmailText): EmailText {
  const snippet = email.snippet ? readableText(email.snippet) : email.snippet;
  const textPlain = email.textPlain
    ? readableText(email.textPlain)
    : email.textPlain;
  if (!email.textHtml) return { ...email, textPlain, snippet };

  try {
    return {
      textHtml: removeHiddenHtml(email.textHtml),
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

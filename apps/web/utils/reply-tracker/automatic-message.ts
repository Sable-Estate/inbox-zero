import { extractEmailAddress } from "@/utils/email";
import type { ParsedMessageHeaders } from "@/utils/types";

type MessageMarks = {
  headers: Partial<ParsedMessageHeaders>;
  subject?: string;
};

export type AutomaticKind = "failed-delivery" | "automatic";

/**
 * "failed-delivery": the mail system says the email did not arrive.
 * "automatic": an out-of-office reply, a delay notice or bulk mail, which is not
 * an answer from a person. Not known counts as a real answer.
 */
export function getAutomaticKind(message: MessageMarks): AutomaticKind | null {
  if (isFromMailSystem(message.headers.from)) {
    const subject = (message.subject ?? message.headers.subject ?? "").trim();
    return /\(delay\)$/i.test(subject) ? "automatic" : "failed-delivery";
  }
  const { headers } = message;
  const autoSubmitted = headers["auto-submitted"]?.trim().toLowerCase();
  if (autoSubmitted && autoSubmitted !== "no") return "automatic";
  if (headers["x-autoreply"] !== undefined) return "automatic";
  if (headers["x-autorespond"] !== undefined) return "automatic";
  const precedence = headers.precedence?.trim().toLowerCase();
  if (
    precedence === "auto_reply" ||
    precedence === "bulk" ||
    precedence === "junk"
  )
    return "automatic";
  return null;
}

export function isAutomaticAnswer(message: MessageMarks) {
  return getAutomaticKind(message) === "automatic";
}

function isFromMailSystem(from: string | undefined) {
  const address = extractEmailAddress(from ?? "").toLowerCase();
  const local = address.split("@")[0];
  return local === "mailer-daemon" || local === "postmaster";
}

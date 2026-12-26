import {
  extractEmailAddress,
  extractEmailAddresses,
  isSameEmailAddress,
} from "@/utils/email";
import type { ParsedMessageHeaders } from "@/utils/types";

type MessageMarks = {
  headers: Partial<ParsedMessageHeaders>;
};

export type AutomaticKind = "failed-delivery" | "automatic";

/**
 * "failed-delivery": a mail system says the email finally did not arrive, told
 * by the X-Failed-Recipients header. "automatic": an out-of-office reply, a
 * notice from a mail system without that header, or another automatic answer.
 * Mailing lists and helpdesks mark a person's own reply as bulk, so that is
 * not a sign. Not known counts as a real answer.
 */
export function getAutomaticKind(message: MessageMarks): AutomaticKind | null {
  const { headers } = message;
  if (isFromMailSystem(headers.from))
    return headers["x-failed-recipients"]?.trim()
      ? "failed-delivery"
      : "automatic";
  const autoSubmitted = headers["auto-submitted"]?.trim().toLowerCase();
  if (autoSubmitted && autoSubmitted !== "no") return "automatic";
  if (headers["x-autoreply"] !== undefined) return "automatic";
  if (headers["x-autorespond"] !== undefined) return "automatic";
  if (headers.precedence?.trim().toLowerCase() === "auto_reply")
    return "automatic";
  return null;
}

export function isAutomaticAnswer(message: MessageMarks) {
  return getAutomaticKind(message) === "automatic";
}

/**
 * Whether a failed delivery notice names a main recipient (To) of the email
 * that was sent. A failed copy recipient does not count.
 */
export function failedNoticeNamesRecipient({
  notice,
  sent,
}: {
  notice: MessageMarks;
  sent: MessageMarks;
}) {
  const failed = extractEmailAddresses(
    notice.headers["x-failed-recipients"] ?? "",
  );
  const recipients = extractEmailAddresses(sent.headers.to ?? "");
  return failed.some((address) =>
    recipients.some((recipient) => isSameEmailAddress(address, recipient)),
  );
}

function isFromMailSystem(from: string | undefined) {
  const address = extractEmailAddress(from ?? "").toLowerCase();
  const local = address.split("@")[0];
  return (
    local === "mailer-daemon" ||
    local === "postmaster" ||
    local.startsWith("microsoftexchange")
  );
}

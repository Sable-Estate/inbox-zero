import type { gmail_v1 } from "@googleapis/gmail";
import { extractEmailAddress } from "@/utils/email";

type HeaderLookup = (name: string) => string | undefined;

/**
 * Facts about one message that tell a real answer from an automatic one and a
 * failed delivery from a normal message. Both are optional: not known means
 * the provider did not hand over enough to tell.
 */
export type MessageSignals = {
  deliveryFailed?: boolean;
  automatic?: boolean;
};

/**
 * Automatic by RFC 3834 and the common vendor headers: Auto-Submitted other
 * than "no", X-Autoreply, X-Autorespond, or Precedence auto_reply, bulk, junk.
 */
export function isAutomaticByHeaders(header: HeaderLookup) {
  const autoSubmitted = header("auto-submitted")?.trim().toLowerCase();
  if (autoSubmitted && autoSubmitted.split(";")[0].trim() !== "no") return true;
  if (header("x-autoreply") !== undefined) return true;
  if (header("x-autorespond") !== undefined) return true;
  const precedence = header("precedence")?.trim().toLowerCase();
  return (
    precedence === "auto_reply" ||
    precedence === "bulk" ||
    precedence === "junk"
  );
}

/**
 * Outlook: the message class (MAPI PidTagMessageClass, MS-OXOMSG) of a
 * non-delivery report starts with REPORT. and ends with .NDR. Delay notices
 * (.Delayed), delivery receipts (.DR) and read receipts never count.
 */
export function isFailedDeliveryMessageClass(
  messageClass: string | null | undefined,
) {
  const value = messageClass?.trim().toUpperCase();
  return Boolean(value?.startsWith("REPORT.") && value.endsWith(".NDR"));
}

export function outlookMessageSignals({
  internetMessageHeaders,
  extendedProperties,
}: {
  internetMessageHeaders?: Array<{
    name?: string | null;
    value?: string | null;
  }> | null;
  extendedProperties?: Array<{
    id?: string | null;
    value?: string | null;
  }> | null;
}): MessageSignals {
  const signals: MessageSignals = {};
  if (Array.isArray(internetMessageHeaders)) {
    signals.automatic = isAutomaticByHeaders(
      (name) =>
        internetMessageHeaders.find(
          (header) => header.name?.toLowerCase() === name,
        )?.value ?? undefined,
    );
  }
  const messageClass = extendedProperties?.find(
    (property) => property.id?.toLowerCase() === "string 0x001a",
  )?.value;
  if (isFailedDeliveryMessageClass(messageClass)) signals.deliveryFailed = true;
  return signals;
}

/**
 * Gmail: a multipart/report whose message/delivery-status part says
 * "Action: failed" (RFC 3464). When Gmail does not hand that part's text over,
 * only the exact Google bounce sender with X-Failed-Recipients and a subject
 * ending in "(Failure)" counts. "Action: delayed" never counts.
 */
export function gmailMessageSignals(
  payload: gmail_v1.Schema$MessagePart | null | undefined,
): MessageSignals {
  const headers = payload?.headers;
  if (!payload || !headers || !isFullFormat(payload)) return {};
  const header: HeaderLookup = (name) =>
    headers.find((item) => item.name?.toLowerCase() === name)?.value ??
    undefined;
  const signals: MessageSignals = { automatic: isAutomaticByHeaders(header) };
  if (gmailDeliveryFailed(payload, header)) signals.deliveryFailed = true;
  return signals;
}

function gmailDeliveryFailed(
  payload: gmail_v1.Schema$MessagePart,
  header: HeaderLookup,
) {
  if (payload.mimeType?.toLowerCase() === "multipart/report") {
    const status = findPart(payload, "message/delivery-status");
    const text = status?.body?.data
      ? Buffer.from(status.body.data, "base64url").toString("utf8")
      : null;
    if (text) return /^\s*Action:\s*failed\b/im.test(text);
  }
  return (
    extractEmailAddress(header("from") ?? "").toLowerCase() ===
      "mailer-daemon@googlemail.com" &&
    header("x-failed-recipients") !== undefined &&
    /\(Failure\)$/.test((header("subject") ?? "").trim())
  );
}

// Metadata-format messages carry only the headers asked for, so the absence of
// a header there says nothing.
function isFullFormat(payload: gmail_v1.Schema$MessagePart) {
  return Boolean(
    payload.parts?.length || payload.body?.size || payload.body?.data,
  );
}

function findPart(
  part: gmail_v1.Schema$MessagePart,
  mimeType: string,
): gmail_v1.Schema$MessagePart | undefined {
  if (part.mimeType?.toLowerCase() === mimeType) return part;
  for (const child of part.parts ?? []) {
    const found = findPart(child, mimeType);
    if (found) return found;
  }
  return;
}

import type { ParsedMessage } from "@/utils/types";
import type { EngineItem } from "@/utils/engine/types";
import type { MappedMail } from "@/utils/engine/mail/pass-types";
import { fileItemId, people } from "@/utils/engine/mail/gmail-map";
import { isBulkMail } from "@/utils/engine/mail/bulk";

const BULK_SUFFIX = "|l";

// Mail the person keeps: spam, trash and drafts stay out of the index.
export function isImapKeptOut(message: ParsedMessage) {
  return (message.labelIds ?? []).some(
    (l) => l === "SPAM" || l === "TRASH" || l === "DRAFT",
  );
}

export function imapSentAtMs(message: ParsedMessage) {
  const ms = Date.parse(message.internalDate ?? message.date);
  if (!Number.isFinite(ms)) throw new Error("Invalid message date");
  return ms;
}

// Changes when the folder, the Bcc or the bulk mark is taken along, so such
// mail already known is read and sent once more, and only once.
export function imapMark(
  message: ParsedMessage,
  options: { bcc?: boolean; bulk?: boolean } = {},
) {
  const sent = isSent(message);
  return `${folderOf(message)}${options.bcc && sent ? "|b" : ""}${options.bulk && isImapBulk(message) ? BULK_SUFFIX : ""}`;
}

// The mail item and one item per attachment. Never a body, a snippet or a url.
export function mapImapMessage({
  message,
  version,
  bcc = false,
  bulk = false,
}: {
  message: ParsedMessage;
  version: number;
  bcc?: boolean;
  bulk?: boolean;
}): MappedMail {
  const sentAt = new Date(imapSentAtMs(message)).toISOString();
  const from = people(message.headers.from, "from");
  const threadId = message.threadId || undefined;
  const references = message.headers.references;
  const files = (message.attachments ?? []).map(
    (a, i): EngineItem => ({
      item_id: fileItemId(message.id, i + 1),
      kind: "file",
      version,
      op: "upsert",
      title: a.filename ?? "",
      mime: a.mimeType || undefined,
      size: a.size || undefined,
      people: from,
      dates: { sent_at: sentAt },
      container: { thread: threadId },
    }),
  );
  const mail: EngineItem = {
    item_id: message.id,
    kind: "email",
    version,
    op: "upsert",
    title: message.subject ?? "",
    people: [
      ...from,
      ...people(message.headers.to, "to"),
      ...people(message.headers.cc, "cc"),
      ...(bcc && isSent(message) ? people(message.headers.bcc, "bcc") : []),
    ],
    dates: { sent_at: sentAt },
    container: { thread: threadId, folder: folderOf(message) },
    links: {
      message_id: message.headers["message-id"],
      in_reply_to: message.headers["in-reply-to"],
      references: references ? references.split(/\s+/).filter(Boolean) : [],
      provider_thread_id: threadId,
    },
    labels: [],
    ...(bulk && isImapBulk(message) ? { bulk: true } : {}),
  };
  return {
    mark: imapMark(message, { bcc, bulk }),
    files: files.length,
    items: [mail, ...files],
  };
}

function isSent(message: ParsedMessage) {
  return (message.labelIds ?? []).includes("SENT");
}

function folderOf(message: ParsedMessage) {
  const labels = message.labelIds ?? [];
  if (labels.includes("INBOX")) return "inbox";
  return labels.includes("SENT") ? "sent" : "archive";
}

function isImapBulk(message: ParsedMessage) {
  const { headers } = message;
  return isBulkMail(
    (name) =>
      name === "list-unsubscribe"
        ? headers["list-unsubscribe"]
        : name === "precedence"
          ? headers.precedence
          : undefined,
    isSent(message),
  );
}

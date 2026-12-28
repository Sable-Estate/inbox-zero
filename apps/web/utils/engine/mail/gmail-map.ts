import type { gmail_v1 } from "@googleapis/gmail";
import {
  extractEmailAddress,
  extractNameFromEmail,
  splitRecipientList,
} from "@/utils/email";
import type { EngineItem } from "@/utils/engine/types";
import { isBulkMail } from "@/utils/engine/mail/bulk";

export const fileItemId = (messageId: string, n: number) =>
  `${messageId}/file/${n}`;

export type MappedMail = {
  mark: string;
  files: number;
  items: EngineItem[];
};

// Spam, trash and drafts are not mail the person keeps.
export function isKeptOut(message: gmail_v1.Schema$Message) {
  return (message.labelIds ?? []).some(
    (l) => l === "SPAM" || l === "TRASH" || l === "DRAFT",
  );
}

export function sentAtMs(message: gmail_v1.Schema$Message) {
  const ms = Number(message.internalDate);
  if (!Number.isSafeInteger(ms)) throw new Error("Invalid message date");
  return ms;
}

// Changes when the Bcc is taken along, and for bulk mail when the bulk mark is
// taken along, so that such mail already known is read and sent once more, and
// only once.
export function gmailMark(
  message: gmail_v1.Schema$Message,
  bcc: boolean,
  bulk = false,
) {
  return `${message.historyId ?? ""}${bcc && isSent(message) ? "+b" : ""}${bulk && isGmailBulk(message) ? "+l" : ""}`;
}

export function isGmailBulk(message: gmail_v1.Schema$Message) {
  const headers = headerMap(message);
  return isBulkMail((name) => headers.get(name), isSent(message));
}

function headerMap(message: gmail_v1.Schema$Message) {
  const headers = new Map<string, string>();
  for (const h of message.payload?.headers ?? []) {
    const name = h.name?.toLowerCase();
    if (name && h.value !== null && h.value !== undefined && !headers.has(name))
      headers.set(name, h.value);
  }
  return headers;
}

function isSent(message: gmail_v1.Schema$Message) {
  return (message.labelIds ?? []).includes("SENT");
}

// The mail item and one item per real attachment. Never a body, a snippet,
// a url or headers beyond the ones the contract has a field for. The Bcc goes
// only for mail the person sent, and only when the engine takes it, as the
// bulk mark does.
export function mapGmailMessage({
  message,
  userLabels,
  version,
  bcc = false,
  bulk = false,
}: {
  message: gmail_v1.Schema$Message;
  userLabels: Map<string, string>;
  version: number;
  bcc?: boolean;
  bulk?: boolean;
}): MappedMail {
  const id = message.id as string;
  const headers = headerMap(message);
  const from = people(headers.get("from"), "from");
  const sentAt = new Date(sentAtMs(message)).toISOString();
  const threadId = message.threadId ?? undefined;
  const labelIds = message.labelIds ?? [];
  const folder = labelIds.includes("INBOX")
    ? "inbox"
    : labelIds.includes("SENT")
      ? "sent"
      : "archive";
  const labels = labelIds
    .map((l) => userLabels.get(l))
    .filter((l): l is string => !!l);
  const references = headers.get("references");

  const mail: EngineItem = {
    item_id: id,
    kind: "email",
    version,
    op: "upsert",
    title: headers.get("subject") ?? "",
    people: [
      ...from,
      ...people(headers.get("to"), "to"),
      ...people(headers.get("cc"), "cc"),
      ...(bcc && isSent(message) ? people(headers.get("bcc"), "bcc") : []),
    ],
    dates: { sent_at: sentAt },
    container: { thread: threadId, folder },
    links: {
      message_id: headers.get("message-id"),
      in_reply_to: headers.get("in-reply-to"),
      references: references ? references.split(/\s+/).filter(Boolean) : [],
      provider_thread_id: threadId,
    },
    size: message.sizeEstimate ?? undefined,
    labels,
    ...(bulk && isGmailBulk(message) ? { bulk: true } : {}),
  };

  const attachments = realAttachments(message.payload);
  const files = attachments.map(
    (part, i): EngineItem => ({
      item_id: fileItemId(id, i + 1),
      kind: "file",
      version,
      op: "upsert",
      title: part.filename ?? "",
      mime: part.mimeType ?? undefined,
      size: part.body?.size ?? undefined,
      people: from,
      dates: { sent_at: sentAt },
      container: { thread: threadId },
    }),
  );
  return {
    mark: gmailMark(message, bcc, bulk),
    files: files.length,
    items: [mail, ...files],
  };
}

export function deleteItems(messageId: string, files: number, version: number) {
  const items: EngineItem[] = [
    { item_id: messageId, kind: "email", version, op: "delete" },
  ];
  for (let n = 1; n <= files; n++) {
    items.push({
      item_id: fileItemId(messageId, n),
      kind: "file",
      version,
      op: "delete",
    });
  }
  return items;
}

export function people(
  header: string | undefined,
  role: "from" | "to" | "cc" | "bcc",
) {
  return splitRecipientList(header ?? "")
    .map((part) => ({
      address: extractEmailAddress(part).toLowerCase(),
      name: extractNameFromEmail(part),
      role,
    }))
    .filter((p) => p.address.includes("@"))
    .map((p) => (p.name === p.address ? { ...p, name: undefined } : p));
}

export function realAttachments(root: gmail_v1.Schema$MessagePart | undefined) {
  const found: gmail_v1.Schema$MessagePart[] = [];
  const walk = (part: gmail_v1.Schema$MessagePart) => {
    if (part.filename && !isInline(part)) found.push(part);
    for (const child of part.parts ?? []) walk(child);
  };
  if (root) walk(root);
  return found;
}

// Only a picture shown inside the text is left out; a PDF is a file even
// with a Content-ID or an inline disposition.
export function isInline(part: gmail_v1.Schema$MessagePart) {
  if (!part.mimeType?.toLowerCase().startsWith("image/")) return false;
  const header = (name: string) =>
    part.headers
      ?.find((h) => h.name?.toLowerCase() === name)
      ?.value?.toLowerCase();
  const disposition = header("content-disposition") ?? "";
  if (disposition.startsWith("attachment")) return false;
  return disposition.startsWith("inline") || header("content-id") !== undefined;
}

import type { EngineItem } from "@/utils/engine/types";
import type { FolderInfo } from "@/utils/engine/mail/outlook-folders";
import type { MappedMail } from "@/utils/engine/mail/pass-types";
import { fileItemId } from "@/utils/engine/mail/gmail-map";
import type { GraphMessage } from "@/utils/engine/mail/outlook-graph";
import { isBulkMail } from "@/utils/engine/mail/bulk";

const BULK_SUFFIX = "|l";

// Changes for sent mail when the Bcc is taken along, and for bulk mail when the
// bulk mark is taken along, so that it is read and sent once more, and only once.
export function outlookMark(
  message: GraphMessage,
  options: {
    bcc?: boolean;
    bulk?: boolean;
    sent?: boolean;
    stored?: string | null;
  } = {},
) {
  const { bcc = false, bulk = false, sent = false, stored } = options;
  return `${message.changeKey ?? ""}|${message.parentFolderId ?? ""}${bcc && sent ? "|b" : ""}${bulk && outlookBulk(message, sent, stored) ? BULK_SUFFIX : ""}`;
}

// A message that came without headers says nothing about being bulk mail: it
// keeps what is stored, and is never taken for a plain one.
export function outlookBulk(
  message: GraphMessage,
  sent: boolean,
  stored?: string | null,
) {
  if (message.internetMessageHeaders?.length) {
    return isOutlookBulk(message, sent);
  }
  return stored?.endsWith(BULK_SUFFIX) === true;
}

// A message that is not a draft and has no headers at all.
export function lacksHeaders(message: GraphMessage) {
  return !message.isDraft && !message.internetMessageHeaders?.length;
}

// A check that lists without headers compares marks without the bulk part.
export function withoutBulkMark(mark: string | null) {
  return mark?.endsWith(BULK_SUFFIX)
    ? mark.slice(0, -BULK_SUFFIX.length)
    : mark;
}

export function isOutlookBulk(message: GraphMessage, sent: boolean) {
  const headers = new Map<string, string>();
  for (const h of message.internetMessageHeaders ?? []) {
    const name = h.name?.toLowerCase();
    if (name && typeof h.value === "string" && !headers.has(name))
      headers.set(name, h.value);
  }
  return isBulkMail((name) => headers.get(name), sent);
}

export function outlookSentAt(message: GraphMessage) {
  const ms = Date.parse(message.receivedDateTime ?? "");
  if (!Number.isFinite(ms)) throw new Error("Invalid message date");
  return ms;
}

// The mail item and one item per real attachment. Never a body, a preview,
// Bcc, a url or headers; the bulk mark is only a yes.
export function mapOutlookMessage({
  message,
  folder,
  version,
  bcc = false,
  bulk = false,
  stored,
}: {
  message: GraphMessage;
  folder: FolderInfo;
  version: number;
  bcc?: boolean;
  bulk?: boolean;
  stored?: string | null;
}): MappedMail {
  const sent = folder.folder === "sent";
  const withBcc = bcc && sent;
  const id = message.id as string;
  const from = people(message.from ? [message.from] : [], "from");
  const sentAt = new Date(outlookSentAt(message)).toISOString();
  const threadId = message.conversationId ?? undefined;
  const props = extendedProperties(message);
  const references = props.get("string 0x1039");
  const size = Number(props.get("integer 0xe08"));

  const mail: EngineItem = {
    item_id: id,
    kind: "email",
    version,
    op: "upsert",
    title: message.subject ?? "",
    people: [
      ...from,
      ...people(message.toRecipients ?? [], "to"),
      ...people(message.ccRecipients ?? [], "cc"),
      ...(withBcc ? people(message.bccRecipients ?? [], "bcc") : []),
    ],
    dates: { sent_at: sentAt },
    container: { thread: threadId, folder: folder.folder },
    links: {
      message_id: message.internetMessageId ?? undefined,
      in_reply_to: props.get("string 0x1042"),
      references: references ? references.split(/\s+/).filter(Boolean) : [],
      provider_thread_id: threadId,
    },
    size:
      Number.isFinite(size) && props.has("integer 0xe08") ? size : undefined,
    labels: [
      ...(message.categories ?? []),
      ...(folder.label ? [folder.label] : []),
    ],
    ...(bulk && outlookBulk(message, sent, stored) ? { bulk: true } : {}),
  };

  const files = (message.attachments ?? [])
    .filter((a) => !isPictureInText(a))
    .map(
      (a, i): EngineItem => ({
        item_id: fileItemId(id, i + 1),
        kind: "file",
        version,
        op: "upsert",
        title: a.name ?? "",
        mime: a.contentType ?? undefined,
        size: a.size ?? undefined,
        people: from,
        dates: { sent_at: sentAt },
        container: { thread: threadId },
      }),
    );
  return {
    mark: outlookMark(message, { bcc, bulk, sent, stored }),
    files: files.length,
    items: [mail, ...files],
  };
}

// Only a picture shown inside the text is left out; an inline PDF is a file.
export function isPictureInText(attachment: {
  contentType?: string | null;
  isInline?: boolean | null;
}) {
  return (
    attachment.isInline === true &&
    (attachment.contentType ?? "").toLowerCase().startsWith("image/")
  );
}

// Graph writes the property ids in its own case and without leading zeros.
function extendedProperties(message: GraphMessage) {
  const found = new Map<string, string>();
  for (const p of message.singleValueExtendedProperties ?? []) {
    const match = /^(\w+) 0x0*([0-9a-f]+)$/i.exec(p.id ?? "");
    if (match && typeof p.value === "string")
      found.set(
        `${match[1]!.toLowerCase()} 0x${match[2]!.toLowerCase()}`,
        p.value,
      );
  }
  return found;
}

function people(
  recipients: {
    emailAddress?: { address?: string | null; name?: string | null } | null;
  }[],
  role: "from" | "to" | "cc" | "bcc",
) {
  return recipients.flatMap((r) => {
    const address = r.emailAddress?.address?.trim().toLowerCase();
    if (!address?.includes("@")) return [];
    const name = r.emailAddress?.name?.trim();
    return [
      { address, name: name && name !== address ? name : undefined, role },
    ];
  });
}

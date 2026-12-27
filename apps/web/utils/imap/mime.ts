import PostalMime, { type Address, type Email } from "postal-mime";
import type { FetchMessageObject, MessageStructureObject } from "imapflow";
import type { Attachment, ParsedMessage } from "@/utils/types";

type ImapMessageContext = {
  id: string;
  threadId: string;
  labelIds: string[];
  historyId?: string;
};

type AttachmentLeaf = { part: string };

/**
 * The leaves of a BODYSTRUCTURE that postal-mime reports as attachments, in
 * document order. A text/plain or text/html part is the body unless it is
 * marked as an attachment; every other leaf (including message/rfc822) is an
 * attachment. The part numbers are the attachment ids, so streaming a file
 * later asks the server for that one part.
 */
export function listAttachmentLeaves(
  structure: MessageStructureObject | undefined,
): AttachmentLeaf[] {
  const leaves: AttachmentLeaf[] = [];
  const walk = (node: MessageStructureObject) => {
    if (node.childNodes?.length) {
      for (const child of node.childNodes) walk(child);
      return;
    }
    const type = (node.type ?? "").toLowerCase();
    const isBody =
      node.disposition?.toLowerCase() !== "attachment" &&
      (type === "text/plain" || type === "text/html");
    if (!isBody) leaves.push({ part: node.part ?? "1" });
  };
  if (structure) walk(structure);
  return leaves;
}

export async function parseMessageSource(
  source: Buffer,
  context: ImapMessageContext,
  fetched: Pick<FetchMessageObject, "internalDate" | "bodyStructure">,
): Promise<ParsedMessage> {
  const email = await new PostalMime({ rfc822Attachments: true }).parse(source);
  return mapEmail(email, context, fetched);
}

export function mapEmail(
  email: Email,
  context: ImapMessageContext,
  fetched: Pick<FetchMessageObject, "internalDate" | "bodyStructure">,
): ParsedMessage {
  const leaves = listAttachmentLeaves(fetched.bodyStructure);
  const all: Attachment[] = email.attachments.map((attachment, index) => ({
    attachmentId: leaves[index]?.part ?? String(index + 1),
    filename: attachment.filename ?? "",
    mimeType: attachment.mimeType,
    size: attachment.content ? byteLength(attachment.content) : 0,
    headers: {
      "content-description": attachment.description ?? "",
      "content-disposition": attachment.disposition ?? undefined,
      "content-id": attachment.contentId ?? "",
      "content-transfer-encoding": "",
      "content-type": attachment.mimeType,
    },
    ...(attachment.related || attachment.disposition === "inline"
      ? { inline: true }
      : {}),
  })) as Attachment[];
  const isInline = (index: number) => {
    const attachment = email.attachments[index];
    return Boolean(
      attachment?.contentId && attachment.disposition !== "attachment",
    );
  };
  const inline = all.filter((_a, index) => isInline(index));
  const attachments = all.filter((_a, index) => !isInline(index));

  const internalDate = fetched.internalDate
    ? new Date(fetched.internalDate)
    : email.date
      ? new Date(email.date)
      : new Date(0);
  const text = email.text ?? "";
  return {
    id: context.id,
    threadId: context.threadId,
    labelIds: context.labelIds,
    historyId: context.historyId ?? "0",
    snippet: text.replace(/\s+/g, " ").trim().slice(0, 200),
    subject: email.subject ?? "",
    date: email.date ?? internalDate.toISOString(),
    internalDate: String(internalDate.getTime()),
    textPlain: email.text,
    textHtml: email.html,
    attachments,
    inline,
    hasAttachment: attachments.length > 0,
    headers: {
      from: formatAddresses(email.from ? [email.from] : []),
      to: formatAddresses(email.to),
      cc: email.cc ? formatAddresses(email.cc) : undefined,
      bcc: email.bcc ? formatAddresses(email.bcc) : undefined,
      subject: email.subject ?? "",
      date: email.date ?? internalDate.toISOString(),
      "message-id": email.messageId ?? undefined,
      "in-reply-to": email.inReplyTo ?? undefined,
      references: email.references ?? undefined,
      "reply-to": email.replyTo ? formatAddresses(email.replyTo) : undefined,
      "list-unsubscribe": headerValue(email, "list-unsubscribe"),
      "list-unsubscribe-post": headerValue(email, "list-unsubscribe-post"),
      precedence: headerValue(email, "precedence"),
      "auto-submitted": headerValue(email, "auto-submitted"),
      "x-autoreply": headerValue(email, "x-autoreply"),
      "x-autorespond": headerValue(email, "x-autorespond"),
      "x-failed-recipients": headerValue(email, "x-failed-recipients"),
    },
  };
}

function headerValue(email: Email, name: string): string | undefined {
  const header = email.headers.find((h) => h.key === name);
  return header?.value;
}

function byteLength(content: ArrayBuffer | string | Uint8Array) {
  return typeof content === "string"
    ? Buffer.byteLength(content)
    : content.byteLength;
}

export function formatAddresses(addresses: Address[] | undefined): string {
  if (!addresses) return "";
  return addresses
    .flatMap((address) =>
      address.group ? address.group.map(formatOne) : [formatOne(address)],
    )
    .join(", ");
}

function formatOne(address: Address): string {
  const email = address.address ?? "";
  if (!address.name) return email;
  const name = /[",<>@]/.test(address.name)
    ? `"${address.name.replace(/["\\]/g, "\\$&")}"`
    : address.name;
  return email ? `${name} <${email}>` : name;
}

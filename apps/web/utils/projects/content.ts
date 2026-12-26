import type { gmail_v1 } from "@googleapis/gmail";
import prisma from "@/utils/prisma";
import { createScopedLogger } from "@/utils/logger";
import {
  getGmailClientForEmail,
  getOutlookClientForEmail,
} from "@/utils/email-account-client";
import {
  CHECK_SELECT,
  graphGet,
  isItemNotFound,
  type GraphContext,
  type GraphMessage,
} from "@/utils/engine/mail/outlook-graph";
import { folderTree } from "@/utils/engine/mail/outlook-folders";
import {
  isPictureInText,
  outlookSentAt,
} from "@/utils/engine/mail/outlook-map";
import { createRunClock } from "@/utils/engine/run-clock";
import { MESSAGE_EXPAND_ATTACHMENTS } from "@/utils/outlook/message";
import {
  getOutlookAttachment,
  getOutlookAttachmentStream,
} from "@/utils/outlook/attachment";
import { createDriveProviderWithRefresh } from "@/utils/drive/provider";
import { ensureEngineConnection } from "@/utils/engine/identity";
import {
  isKeptOut,
  isInline,
  realAttachments,
} from "@/utils/engine/mail/gmail-map";
import { DriveFileError, openDriveFile } from "@/utils/mcp/drive-read";
import { PDS_MAX_FILE_BYTES } from "@/utils/mcp/pds";
import {
  extractEmailAddress,
  extractNameFromEmail,
  splitRecipientList,
} from "@/utils/email";
import type { EngineSource } from "@/utils/engine/types";

const logger = createScopedLogger("projects-content");

const INLINE_PICTURE_MAX_BYTES = 5 * 1024 * 1024;

// Sources whose content we may read and keep: not Dropbox or Box (names only).
// A source is only offered once its feed is registered too.
export const CONTENT_SOURCES: readonly EngineSource[] = [
  "gmail",
  "microsoft_mail",
  "raven_drive",
  "google_drive",
  "onedrive",
];

export type Person = { address: string; name: string | null };

export type MailContent = {
  kind: "email";
  meta: {
    subject: string;
    from: Person[];
    to: Person[];
    cc: Person[];
    date: string;
    people: Person[];
  };
  threadId: string | null;
  attachments: { name: string; mime: string; size: number }[];
  html: string | null;
  text: string | null;
  inline: { cid: string; mime: string; data: Buffer }[];
};

export type FileContent = {
  kind: "file";
  meta: { name: string; mime: string; size: number };
  // Raven Drive gives a stream, which is stored part by part as it arrives.
  // Gmail attachments and the Google Drive and OneDrive readers only give the
  // whole file at once; those stay whole in memory (at most PDS_MAX_FILE_BYTES).
  data: Buffer | ReadableStream<Uint8Array>;
};

export type Content = MailContent | FileContent;

// Why a copy cannot be made. Said to the adder in plain words.
export class ContentUnavailableError extends Error {
  readonly reason: "deleted" | "too_large" | "unlinked";
  constructor(reason: ContentUnavailableError["reason"]) {
    super(`content unavailable: ${reason}`);
    this.name = "ContentUnavailableError";
    this.reason = reason;
  }
}

type Row = {
  personId: string;
  connectionId: string;
  itemId: string;
  source: string;
};

// Reads one item as the person who added it, after checking that the mailbox
// or drive is still theirs. Bcc is never read.
export async function readItemContent(row: Row): Promise<Content> {
  const connection = await prisma.engineConnection.findFirst({
    where: { id: row.connectionId, personId: row.personId, retiredAt: null },
  });
  if (!connection) throw new ContentUnavailableError("unlinked");
  const live = await ensureEngineConnection({
    source: connection.source as EngineSource,
    sourceRowId: connection.sourceRowId,
  });
  if (live?.connectionId !== connection.id)
    throw new ContentUnavailableError("unlinked");

  const person = await prisma.enginePerson.findUniqueOrThrow({
    where: { id: row.personId },
    select: { userId: true },
  });
  if (live.userId !== person.userId)
    throw new ContentUnavailableError("unlinked");

  switch (connection.source) {
    case "gmail":
      return await readGmail(connection.sourceRowId, row.itemId);
    case "microsoft_mail":
      return await readOutlook(connection.sourceRowId, row.itemId);
    case "raven_drive":
      return await readRavenFile(
        person.userId,
        connection.sourceRowId,
        row.itemId,
      );
    case "google_drive":
    case "onedrive":
      return await readDriveFile(connection.sourceRowId, row.itemId);
    default:
      throw new ContentUnavailableError("unlinked");
  }
}

async function readGmail(
  emailAccountId: string,
  itemId: string,
): Promise<Content> {
  const [messageId, fileNumber] = itemId.split("/file/");
  const gmail = await getGmailClientForEmail({ emailAccountId, logger });
  let message: gmail_v1.Schema$Message;
  try {
    ({ data: message } = await gmail.users.messages.get({
      userId: "me",
      id: messageId,
      format: "full",
    }));
  } catch (error) {
    if ((error as { code?: number }).code === 404)
      throw new ContentUnavailableError("deleted");
    throw error;
  }
  if (isKeptOut(message)) throw new ContentUnavailableError("deleted");

  if (fileNumber !== undefined) {
    const part = realAttachments(message.payload)[Number(fileNumber) - 1];
    if (!part) throw new ContentUnavailableError("deleted");
    const data = await partBytes(gmail, messageId, part);
    if (data.length > PDS_MAX_FILE_BYTES)
      throw new ContentUnavailableError("too_large");
    return {
      kind: "file",
      meta: {
        name: part.filename ?? "attachment",
        mime: part.mimeType ?? "application/octet-stream",
        size: data.length,
      },
      data,
    };
  }

  const header = (name: string) =>
    message.payload?.headers?.find((h) => h.name?.toLowerCase() === name)
      ?.value ?? "";
  const people = (name: string) =>
    splitRecipientList(header(name))
      .map((part) => ({
        address: extractEmailAddress(part).toLowerCase(),
        name: extractNameFromEmail(part),
      }))
      .filter((p) => p.address.includes("@"))
      .map((p) => ({ ...p, name: p.name === p.address ? null : p.name }));
  const from = people("from");
  const to = people("to");
  const cc = people("cc");
  const bodies = { html: null as string | null, text: null as string | null };
  const inlineParts: gmail_v1.Schema$MessagePart[] = [];
  walk(message.payload, (part) => {
    const type = part.mimeType ?? "";
    const isFile = Boolean(part.filename);
    if (!isFile && type === "text/html" && part.body?.data)
      bodies.html ??= decode(part.body.data);
    else if (!isFile && type === "text/plain" && part.body?.data)
      bodies.text ??= decode(part.body.data);
    else if (contentId(part) && (isInline(part) || !part.filename))
      inlineParts.push(part);
  });
  const inline: MailContent["inline"] = [];
  for (const part of inlineParts) {
    const cid = contentId(part);
    if (!cid) continue;
    inline.push({
      cid,
      mime: part.mimeType ?? "application/octet-stream",
      data: await partBytes(gmail, messageId, part),
    });
  }
  return {
    kind: "email",
    meta: {
      subject: header("subject"),
      from,
      to,
      cc,
      date: new Date(Number(message.internalDate)).toISOString(),
      people: [...from, ...to, ...cc],
    },
    threadId: message.threadId ?? null,
    attachments: realAttachments(message.payload).map((part) => ({
      name: part.filename ?? "attachment",
      mime: part.mimeType ?? "application/octet-stream",
      size: part.body?.size ?? 0,
    })),
    html: bodies.html,
    text: bodies.text,
    inline,
  };
}

// Outlook: the same copy as for Gmail. Bcc is never selected, and a draft or a
// message in Deleted Items or Junk is not readable here either.
async function readOutlook(
  emailAccountId: string,
  itemId: string,
): Promise<Content> {
  const [messageId, fileNumber] = itemId.split("/file/");
  const client = await getOutlookClientForEmail({ emailAccountId, logger });
  const ctx: GraphContext = { client, emailAccountId, priority: "current" };
  let message: OutlookBody;
  try {
    message = await graphGet<OutlookBody>(ctx, {
      path: `/me/messages/${encodeURIComponent(messageId)}`,
      select: `${CHECK_SELECT},conversationId,subject,from,toRecipients,ccRecipients,isDraft,body`,
      expand: MESSAGE_EXPAND_ATTACHMENTS,
    });
  } catch (error) {
    if (isItemNotFound(error)) throw new ContentUnavailableError("deleted");
    throw error;
  }
  if (message.id !== messageId || message.isDraft)
    throw new ContentUnavailableError("deleted");
  const folders = folderTree({
    client,
    emailAccountId,
    clock: createRunClock(new Date()),
  });
  if ((await folders.classify(message.parentFolderId, "current")).keptOut)
    throw new ContentUnavailableError("deleted");

  const attachments = message.attachments ?? [];
  const real = attachments.filter((a) => !isPictureInText(a));
  if (fileNumber !== undefined) {
    const file = real[Number(fileNumber) - 1];
    if (!file?.id) throw new ContentUnavailableError("deleted");
    if ((file.size ?? 0) > PDS_MAX_FILE_BYTES)
      throw new ContentUnavailableError("too_large");
    try {
      return {
        kind: "file",
        meta: {
          name: file.name ?? "attachment",
          mime: file.contentType ?? "application/octet-stream",
          size: file.size ?? 0,
        },
        data: await getOutlookAttachmentStream(client, messageId, file.id),
      };
    } catch (error) {
      if (isItemNotFound(error)) throw new ContentUnavailableError("deleted");
      throw error;
    }
  }

  const people = (list: OutlookBody["toRecipients"]) =>
    (list ?? []).flatMap((r) => {
      const address = r.emailAddress?.address?.trim().toLowerCase();
      if (!address?.includes("@")) return [];
      const name = r.emailAddress?.name?.trim();
      return [{ address, name: name && name !== address ? name : null }];
    });
  const from = people(message.from ? [message.from] : []);
  const to = people(message.toRecipients);
  const cc = people(message.ccRecipients);
  const isHtml = message.body?.contentType?.toLowerCase() === "html";
  const inline: MailContent["inline"] = [];
  for (const picture of attachments.filter(isPictureInText)) {
    if (!picture.id || !picture.contentId) continue;
    if ((picture.size ?? 0) > INLINE_PICTURE_MAX_BYTES) continue;
    const full = await getOutlookAttachment(client, messageId, picture.id);
    if (!full.contentBytes) continue;
    inline.push({
      cid: picture.contentId.replace(/^<|>$/g, "").trim(),
      mime: picture.contentType ?? "application/octet-stream",
      data: Buffer.from(full.contentBytes, "base64"),
    });
  }
  return {
    kind: "email",
    meta: {
      subject: message.subject ?? "",
      from,
      to,
      cc,
      date: new Date(outlookSentAt(message)).toISOString(),
      people: [...from, ...to, ...cc],
    },
    threadId: message.conversationId ?? null,
    attachments: real.map((a) => ({
      name: a.name ?? "attachment",
      mime: a.contentType ?? "application/octet-stream",
      size: a.size ?? 0,
    })),
    html: isHtml ? (message.body?.content ?? null) : null,
    text: isHtml ? null : (message.body?.content ?? null),
    inline,
  };
}

type OutlookBody = Omit<GraphMessage, "attachments"> & {
  body?: { contentType?: string | null; content?: string | null } | null;
  attachments?: (NonNullable<GraphMessage["attachments"]>[number] & {
    contentId?: string | null;
  })[];
};

async function readRavenFile(
  userId: string,
  emailAccountId: string,
  itemId: string,
): Promise<Content> {
  try {
    const { file, stream } = await openDriveFile({
      userId,
      emailAccountId,
      itemId,
      maxBytes: PDS_MAX_FILE_BYTES,
      excludeTrashed: true,
    });
    return {
      kind: "file",
      meta: { name: file.name, mime: file.mimeType, size: file.size ?? 0 },
      data: stream,
    };
  } catch (error) {
    throw contentError(error);
  }
}

// A drive error that means the content cannot be had becomes the reason told
// to the adder; any other error is passed on to be tried again.
export function contentError(error: unknown) {
  if (error instanceof DriveFileError) {
    if (error.code === "too_large")
      return new ContentUnavailableError("too_large");
    if (["not_found", "root", "folder"].includes(error.code))
      return new ContentUnavailableError("deleted");
  }
  return error;
}

async function readDriveFile(
  driveConnectionId: string,
  itemId: string,
): Promise<Content> {
  const connection = await prisma.driveConnection.findFirst({
    where: { id: driveConnectionId, isConnected: true },
  });
  if (!connection) throw new ContentUnavailableError("unlinked");
  const known = await prisma.storageFile.findFirst({
    where: { driveConnectionId, fileId: itemId, deletedAt: null },
    select: { sizeBytes: true },
  });
  if (!known) throw new ContentUnavailableError("deleted");
  if (known.sizeBytes !== null && Number(known.sizeBytes) > PDS_MAX_FILE_BYTES)
    throw new ContentUnavailableError("too_large");
  const provider = await createDriveProviderWithRefresh(connection, logger);
  const downloaded = await provider.downloadFile(itemId);
  if (!downloaded) throw new ContentUnavailableError("deleted");
  if (downloaded.content.length > PDS_MAX_FILE_BYTES)
    throw new ContentUnavailableError("too_large");
  return {
    kind: "file",
    meta: {
      name: downloaded.file.name,
      mime: downloaded.file.mimeType || "application/octet-stream",
      size: downloaded.content.length,
    },
    data: downloaded.content,
  };
}

async function partBytes(
  gmail: gmail_v1.Gmail,
  messageId: string,
  part: gmail_v1.Schema$MessagePart,
) {
  if (part.body?.data) return Buffer.from(part.body.data, "base64url");
  if (!part.body?.attachmentId) return Buffer.alloc(0);
  const { data } = await gmail.users.messages.attachments.get({
    userId: "me",
    messageId,
    id: part.body.attachmentId,
  });
  return Buffer.from(data.data ?? "", "base64url");
}

function walk(
  part: gmail_v1.Schema$MessagePart | undefined,
  visit: (part: gmail_v1.Schema$MessagePart) => void,
) {
  if (!part) return;
  visit(part);
  for (const child of part.parts ?? []) walk(child, visit);
}

function contentId(part: gmail_v1.Schema$MessagePart) {
  const value = part.headers?.find(
    (h) => h.name?.toLowerCase() === "content-id",
  )?.value;
  return value?.replace(/^<|>$/g, "").trim() || null;
}

function decode(data: string) {
  return Buffer.from(data, "base64url").toString("utf8");
}

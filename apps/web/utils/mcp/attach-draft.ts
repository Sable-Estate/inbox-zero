import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";
import { EMAIL_ATTACHMENT_LIMITS } from "@inboxzero/email-editor/core";
import { createMcpEmailProvider } from "@/utils/mcp/mailbox-budget";
import { resolveMcpEmailAccount } from "@/utils/mcp/account-selection";
import { resolveMimeType } from "@/utils/mcp/attachment-type";
import { mcpAccountSelectorShape } from "@/utils/mcp/email-tools";
import { safePublicFetch } from "@/utils/mcp/safe-fetch";
import { draftAttachmentMetadataSchema } from "@/utils/actions/draft-attachments.validation";
import { ensureEmailSendingEnabled } from "@/utils/mail";
import type { Logger } from "@/utils/logger";

const MAX_REDIRECTS = 3;
const FETCH_TIMEOUT_MS = 60_000;
const MAX_BYTES = EMAIL_ATTACHMENT_LIMITS.maxFileBytes;
// Base64 is 4/3 the size of the file, plus a little slack for padding.
export const MAX_BASE64_LENGTH = Math.ceil((MAX_BYTES * 4) / 3) + 8;

export const attachToDraftInputShape = {
  ...mcpAccountSelectorShape,
  draftId: z
    .string()
    .trim()
    .min(1)
    .describe("Draft ID returned by create_draft."),
  fromMessageId: z
    .string()
    .trim()
    .min(1)
    .optional()
    .describe(
      "Message ID of an email in this mailbox that holds the file (from read_thread). Use with attachmentId.",
    ),
  attachmentId: z
    .string()
    .trim()
    .min(1)
    .optional()
    .describe("attachmentId of the file on that message (from read_thread)."),
  url: z
    .string()
    .trim()
    .url()
    .optional()
    .describe(
      "Public https link that downloads the file directly (for Dropbox use dl=1; for Google Drive use a direct download link).",
    ),
  contentBase64: z
    .string()
    .max(MAX_BASE64_LENGTH)
    .optional()
    .describe("The file itself, base64 encoded. Use with filename."),
  filename: z
    .string()
    .trim()
    .min(1)
    .max(255)
    .optional()
    .describe(
      "File name. Required with contentBase64; optional otherwise (overrides the original name).",
    ),
  mimeType: z
    .string()
    .trim()
    .max(255)
    .optional()
    .describe("MIME type. Optional; guessed from the source when omitted."),
};

export type AttachSource = {
  filename: string;
  mimeType: string;
  content: Buffer;
};

function tooLarge(maxBytes = MAX_BYTES): never {
  const mb = maxBytes / (1024 * 1024);
  throw new Error(
    maxBytes === MAX_BYTES
      ? `Attachments must be ${mb} MB or smaller. Save the file to Raven Drive with save_to_drive and createLink true, and put the link in the email instead.`
      : `Files must be ${mb} MB or smaller.`,
  );
}

function cleanFilename(name: string) {
  // Control characters end up in MIME headers; path parts are never wanted.
  const base = name
    .replace(/\p{Cc}/gu, "")
    .split(/[\\/]/)
    .pop()
    ?.trim();
  return base ? base.slice(0, 255) : "";
}

function filenameFromDisposition(header: string | null) {
  if (!header) return "";
  const star = /filename\*\s*=\s*[^']*'[^']*'([^;]+)/i.exec(header);
  if (star?.[1]) {
    try {
      return decodeURIComponent(star[1].trim());
    } catch {
      /* fall through to the plain form */
    }
  }
  const plain = /filename\s*=\s*"?([^";]+)"?/i.exec(header);
  return plain?.[1]?.trim() ?? "";
}

function normalizeMimeType(value: string | null | undefined) {
  const type = (value ?? "").split(";")[0]?.trim().toLowerCase();
  return type && /^[\w.+-]+\/[\w.+-]+$/u.test(type)
    ? type
    : "application/octet-stream";
}

async function readCapped(response: Response, maxBytes: number) {
  const declared = Number(response.headers.get("content-length") ?? "0");
  if (declared > maxBytes) {
    await cancelBody(response);
    tooLarge(maxBytes);
  }
  const body = response.body;
  if (!body) throw new Error("The link returned no content.");
  const chunks: Uint8Array[] = [];
  let total = 0;
  const reader = body.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => undefined);
      tooLarge(maxBytes);
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks, total);
}

async function downloadFromUrl(
  url: string,
  maxBytes: number,
): Promise<AttachSource> {
  let current = url;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    const response = await safePublicFetch(current, {
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get("location");
      await cancelBody(response);
      if (!location || hop === MAX_REDIRECTS)
        throw new Error("The link redirected too many times.");
      current = new URL(location, current).toString();
      continue;
    }
    if (!response.ok) {
      await cancelBody(response);
      throw new Error(`The link could not be downloaded (${response.status}).`);
    }
    const content = await readCapped(response, maxBytes);
    const fromPath = cleanFilename(
      decodeURIComponent(new URL(current).pathname.split("/").pop() ?? ""),
    );
    return {
      content,
      filename:
        cleanFilename(
          filenameFromDisposition(response.headers.get("content-disposition")),
        ) ||
        fromPath ||
        "attachment",
      mimeType: normalizeMimeType(response.headers.get("content-type")),
    };
  }
  throw new Error("The link redirected too many times.");
}

/**
 * Downloads a public link one chunk at a time instead of buffering the whole
 * file, so a large save to Raven Drive (outcome 7) never holds a 100 MB file
 * whole in memory. Hashing the full file first would defeat that saving, so
 * the identity used for the upload ledger's dedup key is a stand-in: the
 * link plus its declared size, not the file's bytes. Email attachments are
 * unaffected — `loadAttachmentSource` above still buffers those, since the
 * mail provider already hands them over as a whole buffer.
 */
export async function openUrlPartSource(
  url: string,
  maxBytes: number,
): Promise<{
  filename: string;
  mimeType: string;
  size: number;
  contentHash: string;
  read(): Promise<Uint8Array | null>;
  cancel(): Promise<void>;
}> {
  let current = url;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    const response = await safePublicFetch(current, {
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get("location");
      await cancelBody(response);
      if (!location || hop === MAX_REDIRECTS)
        throw new Error("The link redirected too many times.");
      current = new URL(location, current).toString();
      continue;
    }
    if (!response.ok) {
      await cancelBody(response);
      throw new Error(`The link could not be downloaded (${response.status}).`);
    }
    const size = Number(response.headers.get("content-length") ?? "");
    if (!Number.isFinite(size) || size <= 0) {
      await cancelBody(response);
      throw new Error(
        "The link did not declare a file size, so it cannot be saved to Raven Drive.",
      );
    }
    if (size > maxBytes) {
      await cancelBody(response);
      tooLarge(maxBytes);
    }
    const body = response.body;
    if (!body) throw new Error("The link returned no content.");
    const reader = body.getReader();
    let open = true;
    const cancel = async () => {
      if (!open) return;
      open = false;
      await reader.cancel().catch(() => undefined);
    };
    try {
      let total = 0;
      const read = async (): Promise<Uint8Array | null> => {
        const { done, value } = await reader.read();
        if (done) {
          open = false;
          return null;
        }
        total += value.byteLength;
        if (total > maxBytes) {
          await cancel();
          tooLarge(maxBytes);
        }
        return value;
      };
      const fromPath = cleanFilename(
        decodeURIComponent(new URL(current).pathname.split("/").pop() ?? ""),
      );
      return {
        size,
        contentHash: createHash("sha256")
          .update(`${current}\0${size}`)
          .digest("hex"),
        read,
        cancel,
        filename:
          cleanFilename(
            filenameFromDisposition(
              response.headers.get("content-disposition"),
            ),
          ) ||
          fromPath ||
          "attachment",
        mimeType: normalizeMimeType(response.headers.get("content-type")),
      };
    } catch (error) {
      await cancel();
      throw error;
    }
  }
  throw new Error("The link redirected too many times.");
}

async function cancelBody(response: Response) {
  try {
    await response.body?.cancel().catch(() => undefined);
  } catch {
    // a failed cancel must never replace the real result
  }
}

export type AttachmentSourceInput = {
  fromMessageId?: string;
  attachmentId?: string;
  url?: string;
  contentBase64?: string;
  filename?: string;
};

export function countSources(input: AttachmentSourceInput) {
  return [
    input.fromMessageId || input.attachmentId ? "email" : null,
    input.url ? "url" : null,
    input.contentBase64 ? "content" : null,
  ].filter(Boolean) as string[];
}

/** Reads the file from an email attachment, a public link or base64 content. */
export async function loadAttachmentSource({
  provider,
  fromMessageId,
  attachmentId,
  url,
  contentBase64,
  filename,
  maxBytes,
}: AttachmentSourceInput & {
  provider: {
    getAttachment: (
      messageId: string,
      attachmentId: string,
    ) => Promise<{ data: string; size: number }>;
    getMessage?: (messageId: string) => Promise<{
      attachments?: {
        attachmentId: string;
        filename: string;
        mimeType: string;
        size?: number;
      }[];
    }>;
  };
  maxBytes: number;
}): Promise<AttachSource> {
  if (url) return downloadFromUrl(url, maxBytes);
  if (contentBase64) {
    if (!filename) throw new Error("filename is required with contentBase64.");
    const content = Buffer.from(contentBase64, "base64");
    if (content.length === 0) throw new Error("The file is empty.");
    if (content.length > maxBytes) tooLarge(maxBytes);
    return { content, filename, mimeType: "application/octet-stream" };
  }
  if (!fromMessageId || !attachmentId)
    throw new Error("fromMessageId and attachmentId must be given together.");
  const fetched = await provider.getAttachment(fromMessageId, attachmentId);
  const content = Buffer.from(fetched.data, "base64");
  if (content.length === 0)
    throw new Error("That attachment was not found or is empty.");
  if (content.length > maxBytes) tooLarge(maxBytes);
  // Use the attachment's real name and type when the caller did not give one.
  let known: { filename: string; mimeType: string } | undefined;
  if (provider.getMessage) {
    try {
      const message = await provider.getMessage(fromMessageId);
      known = findKnownAttachment(
        message.attachments,
        attachmentId,
        fetched.size || content.length,
      );
    } catch {
      known = undefined;
    }
  }
  const name = filename || known?.filename || "attachment";
  return {
    content,
    filename: name,
    mimeType: resolveMimeType({
      filename: name === "attachment" ? "" : name,
      mimeType: known?.mimeType,
      content,
    }),
  };
}

/**
 * Gmail issues a new attachmentId on every fetch of a message, so an id that
 * came from an earlier read no longer matches. Fall back to the file's size,
 * then to the id that looks most like the one given.
 */
function findKnownAttachment(
  attachments:
    | {
        attachmentId: string;
        filename: string;
        mimeType: string;
        size?: number;
      }[]
    | undefined,
  attachmentId: string,
  size: number,
) {
  if (!attachments?.length) return;
  const exact = attachments.find((a) => a.attachmentId === attachmentId);
  if (exact) return exact;
  const sameSize = attachments.filter((a) => a.size === size);
  if (sameSize.length <= 1) return sameSize[0];
  const prefix = (id: string) => {
    let i = 0;
    while (i < id.length && id[i] === attachmentId[i]) i++;
    return i;
  };
  return sameSize.reduce((best, a) =>
    prefix(a.attachmentId) > prefix(best.attachmentId) ? a : best,
  );
}

export function sourceFileName(
  source: { filename: string },
  override?: string,
) {
  return cleanFilename(override ?? "") || source.filename;
}

export function sourceMimeType(
  source: { mimeType: string },
  override?: string,
) {
  return normalizeMimeType(override || source.mimeType);
}

export async function attachToDraftForMcp({
  userId,
  draftId,
  fromMessageId,
  attachmentId,
  url,
  contentBase64,
  filename,
  mimeType,
  emailAccountId,
  emailAddress,
  logger,
}: {
  userId: string;
  draftId: string;
  fromMessageId?: string;
  attachmentId?: string;
  url?: string;
  contentBase64?: string;
  filename?: string;
  mimeType?: string;
  emailAccountId?: string;
  emailAddress?: string;
  logger: Logger;
}) {
  ensureEmailSendingEnabled();

  const sources = countSources({
    fromMessageId,
    attachmentId,
    url,
    contentBase64,
  });
  if (sources.length !== 1)
    throw new Error(
      "Give exactly one source: fromMessageId with attachmentId, url, or contentBase64 with filename.",
    );

  const emailAccount = await resolveMcpEmailAccount({
    userId,
    emailAccountId,
    emailAddress,
  });
  const provider = await createMcpEmailProvider({
    emailAccountId: emailAccount.id,
    provider: emailAccount.provider,
    logger,
  });

  const draft = await provider.getDraft(draftId);
  if (!draft) throw new Error("Draft not found in the selected mailbox.");

  const source = await loadAttachmentSource({
    provider,
    fromMessageId,
    attachmentId,
    url,
    contentBase64,
    filename,
    maxBytes: MAX_BYTES,
  });

  const finalName = cleanFilename(filename ?? "") || source.filename;
  const finalType = normalizeMimeType(mimeType || source.mimeType);

  const metadata = draftAttachmentMetadataSchema.parse({
    id: randomUUID().replaceAll("-", "").slice(0, 32),
    filename: finalName,
    mimeType: finalType,
    size: source.content.length,
    disposition: "attachment",
  });

  const result = await provider.addDraftAttachment(draftId, {
    ...metadata,
    content: source.content,
  });

  logger.info("Attached file to draft", {
    size: metadata.size,
    source: sources[0],
  });

  return {
    emailAccount,
    draftId,
    attached: { filename: metadata.filename, size: metadata.size },
    attachments: result.attachments.map((item) => ({
      filename: item.filename,
      size: item.size,
    })),
  };
}

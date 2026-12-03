import { randomUUID } from "node:crypto";
import { z } from "zod";
import { EMAIL_ATTACHMENT_LIMITS } from "@inboxzero/email-editor/core";
import { createEmailProvider } from "@/utils/email/provider";
import { resolveMcpEmailAccount } from "@/utils/mcp/account-selection";
import { mcpAccountSelectorShape } from "@/utils/mcp/email-tools";
import { safePublicFetch } from "@/utils/mcp/safe-fetch";
import { draftAttachmentMetadataSchema } from "@/utils/actions/draft-attachments.validation";
import { ensureEmailSendingEnabled } from "@/utils/mail";
import type { Logger } from "@/utils/logger";

const MAX_REDIRECTS = 3;
const FETCH_TIMEOUT_MS = 60_000;
const MAX_BYTES = EMAIL_ATTACHMENT_LIMITS.maxFileBytes;
// Base64 is 4/3 the size of the file, plus a little slack for padding.
const MAX_BASE64_LENGTH = Math.ceil((MAX_BYTES * 4) / 3) + 8;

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

type AttachSource = {
  filename: string;
  mimeType: string;
  content: Buffer;
};

function tooLarge(): never {
  const mb = MAX_BYTES / (1024 * 1024);
  throw new Error(
    `Attachments must be ${mb} MB or smaller. Share a link to the file instead of attaching it.`,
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

async function readCapped(response: Response) {
  const declared = Number(response.headers.get("content-length") ?? "0");
  if (declared > MAX_BYTES) tooLarge();
  const body = response.body;
  if (!body) throw new Error("The link returned no content.");
  const chunks: Uint8Array[] = [];
  let total = 0;
  const reader = body.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > MAX_BYTES) {
      await reader.cancel();
      tooLarge();
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks, total);
}

async function downloadFromUrl(url: string): Promise<AttachSource> {
  let current = url;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    const response = await safePublicFetch(current, {
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get("location");
      if (!location || hop === MAX_REDIRECTS)
        throw new Error("The link redirected too many times.");
      current = new URL(location, current).toString();
      continue;
    }
    if (!response.ok)
      throw new Error(`The link could not be downloaded (${response.status}).`);
    const content = await readCapped(response);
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

  const sources = [
    fromMessageId || attachmentId ? "email" : null,
    url ? "url" : null,
    contentBase64 ? "content" : null,
  ].filter(Boolean);
  if (sources.length !== 1)
    throw new Error(
      "Give exactly one source: fromMessageId with attachmentId, url, or contentBase64 with filename.",
    );

  const emailAccount = await resolveMcpEmailAccount({
    userId,
    emailAccountId,
    emailAddress,
  });
  const provider = await createEmailProvider({
    emailAccountId: emailAccount.id,
    provider: emailAccount.provider,
    logger,
  });

  const draft = await provider.getDraft(draftId);
  if (!draft) throw new Error("Draft not found in the selected mailbox.");

  let source: AttachSource;
  if (url) {
    source = await downloadFromUrl(url);
  } else if (contentBase64) {
    if (!filename) throw new Error("filename is required with contentBase64.");
    const content = Buffer.from(contentBase64, "base64");
    if (content.length === 0) throw new Error("The file is empty.");
    if (content.length > MAX_BYTES) tooLarge();
    source = { content, filename, mimeType: "application/octet-stream" };
  } else {
    if (!fromMessageId || !attachmentId)
      throw new Error("fromMessageId and attachmentId must be given together.");
    const fetched = await provider.getAttachment(fromMessageId, attachmentId);
    const content = Buffer.from(fetched.data, "base64");
    if (content.length === 0)
      throw new Error("That attachment was not found or is empty.");
    if (content.length > MAX_BYTES) tooLarge();
    source = {
      content,
      filename: filename || "attachment",
      mimeType: "application/octet-stream",
    };
  }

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

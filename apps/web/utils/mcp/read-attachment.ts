import { z } from "zod";
import { createEmailProvider } from "@/utils/email/provider";
import { resolveMcpEmailAccount } from "@/utils/mcp/account-selection";
import { mcpAccountSelectorShape } from "@/utils/mcp/email-tools";
import { loadAttachmentSource } from "@/utils/mcp/attach-draft";
import { extractTextFromDocument } from "@/utils/drive/document-extraction";
import type { Logger } from "@/utils/logger";

const MAX_READ_BYTES = 25 * 1024 * 1024;
const DEFAULT_CHARS = 20_000;
const MAX_CHARS = 50_000;

export const readAttachmentInputShape = {
  ...mcpAccountSelectorShape,
  messageId: z
    .string()
    .trim()
    .min(1)
    .describe("Message ID of the email (from read_thread)."),
  attachmentId: z
    .string()
    .trim()
    .min(1)
    .describe("attachmentId of the file on that message (from read_thread)."),
  maxChars: z
    .number()
    .int()
    .min(1000)
    .max(MAX_CHARS)
    .optional()
    .describe(`Text to return at most (default ${DEFAULT_CHARS}).`),
};

const PLAIN_EXTENSIONS: Record<string, string> = {
  txt: "text/plain",
  csv: "text/plain",
  tsv: "text/plain",
  json: "text/plain",
  md: "text/plain",
  xml: "text/plain",
  html: "text/plain",
  htm: "text/plain",
  log: "text/plain",
  ics: "text/plain",
};

/** Outlook often reports octet-stream, so fall back to the file extension. */
export function extractionTypeFor(filename: string, mimeType: string) {
  const type = mimeType.toLowerCase();
  if (
    type === "application/pdf" ||
    type ===
      "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
  )
    return type;
  if (type.startsWith("text/") || type === "application/json")
    return "text/plain";
  const ext = filename.split(".").pop()?.toLowerCase() ?? "";
  if (ext === "pdf") return "application/pdf";
  if (ext === "docx")
    return "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
  return PLAIN_EXTENSIONS[ext] ?? null;
}

export async function readAttachmentForMcp({
  userId,
  messageId,
  attachmentId,
  maxChars = DEFAULT_CHARS,
  emailAccountId,
  emailAddress,
  logger,
}: {
  userId: string;
  messageId: string;
  attachmentId: string;
  maxChars?: number;
  emailAccountId?: string;
  emailAddress?: string;
  logger: Logger;
}) {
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
  const source = await loadAttachmentSource({
    provider,
    fromMessageId: messageId,
    attachmentId,
    maxBytes: MAX_READ_BYTES,
  });

  const file = {
    filename: source.filename,
    mimeType: source.mimeType,
    size: source.content.length,
  };
  const type = extractionTypeFor(source.filename, source.mimeType);
  if (!type)
    return {
      emailAccount,
      file,
      readable: false,
      note: "This file type cannot be read as text here. Use save_to_drive to keep it and share its link, or attach_to_draft to forward it.",
    };

  const extracted = await extractTextFromDocument(source.content, type, {
    maxLength: maxChars,
    logger,
  });
  if (!extracted?.text.trim())
    return {
      emailAccount,
      file,
      readable: false,
      note: "No text could be read from this file (it may be a scan or image). Use save_to_drive to keep it and share its link.",
    };

  logger.info("Read attachment", { size: file.size, type });
  return {
    emailAccount,
    file,
    readable: true,
    pageCount: extracted.pageCount,
    truncated: extracted.truncated,
    text: extracted.text,
  };
}

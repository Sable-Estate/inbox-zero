import { z } from "zod";
import { createMcpEmailProvider } from "@/utils/mcp/mailbox-budget";
import { resolveMcpEmailAccount } from "@/utils/mcp/account-selection";
import { mcpAccountSelectorShape } from "@/utils/mcp/email-tools";
import { loadAttachmentSource } from "@/utils/mcp/attach-draft";
import { archiveKindFor, listArchive } from "@/utils/mcp/archive";
import { readableDescription } from "@/utils/ai/content-sanitizer";
import { readableText } from "@/utils/ai/readable-text";
import { extractPptxText, extractXlsxText } from "@/utils/mcp/office-text";
import { extractTextFromDocument } from "@/utils/drive/document-extraction";
import type { Logger } from "@/utils/logger";

export const MAX_READ_BYTES = 100 * 1024 * 1024;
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
  entryPath: z
    .string()
    .trim()
    .min(1)
    .max(1024)
    .optional()
    .describe(
      "For zip, tar, tar.gz and gzip attachments: the path of one file inside the archive to open (paths come from the first call, which lists the contents).",
    ),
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

const XLSX =
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
const PPTX =
  "application/vnd.openxmlformats-officedocument.presentationml.presentation";
const DOCX =
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
const IMAGE_TYPES: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
};
const MAX_IMAGE_BYTES = 4 * 1024 * 1024;

/** Outlook often reports octet-stream, so fall back to the file extension. */
export function extractionTypeFor(filename: string, mimeType: string) {
  const type = mimeType.toLowerCase();
  if (
    type === "application/pdf" ||
    type === DOCX ||
    type === XLSX ||
    type === PPTX
  )
    return type;
  if (Object.values(IMAGE_TYPES).includes(type)) return type;
  if (type.startsWith("text/") || type === "application/json")
    return "text/plain";
  const ext = filename.split(".").pop()?.toLowerCase() ?? "";
  if (ext === "pdf") return "application/pdf";
  if (ext === "docx") return DOCX;
  if (ext === "xlsx") return XLSX;
  if (ext === "pptx") return PPTX;
  return IMAGE_TYPES[ext] ?? PLAIN_EXTENSIONS[ext] ?? null;
}

export type Content = {
  readable: boolean;
  note?: string;
  text?: string;
  truncated?: boolean;
  pageCount?: number;
  imageBase64?: string;
  imageMimeType?: string;
  archive?: {
    kind: string;
    entryCount: number;
    entries: { path: string; size: number }[];
    listTruncated: boolean;
  };
};

const MAX_LISTED = 200;
const PREVIEW_ENTRY_BYTES = 5 * 1024 * 1024;

/** Reads one file's bytes (or lists an archive), whatever its type. */
export async function readContent(
  input: Parameters<typeof readContentAsFound>[0],
): Promise<Content> {
  const found = await readContentAsFound(readableHtmlFile(input));
  return {
    ...found,
    text: found.text === undefined ? undefined : readableText(found.text),
    archive: found.archive && {
      ...found.archive,
      entries: found.archive.entries.map((entry) => ({
        ...entry,
        path: readableText(entry.path),
      })),
    },
  };
}

// A web page is read as the text a reader sees, not as markup.
function readableHtmlFile<
  T extends { content: Buffer; filename: string; mimeType: string },
>(input: T): T {
  const isHtml =
    input.mimeType.toLowerCase().startsWith("text/html") ||
    /\.x?html?$/i.test(input.filename);
  if (!isHtml) return input;
  const { content } = input;
  const utf16 = content[0] === 0xff && content[1] === 0xfe;
  const text = content.toString(utf16 ? "utf16le" : "utf8");
  return {
    ...input,
    content: Buffer.from(readableDescription(text)),
    mimeType: "text/plain",
  };
}

async function readContentAsFound({
  content,
  filename,
  mimeType,
  maxChars,
  entryPath,
  depth,
  logger,
}: {
  content: Buffer;
  filename: string;
  mimeType: string;
  maxChars: number;
  entryPath?: string;
  depth: number;
  logger: Logger;
}): Promise<Content> {
  const type = extractionTypeFor(filename, mimeType);

  if (!type) {
    const kind = archiveKindFor(filename, mimeType);
    if (!kind || depth >= 2)
      return {
        readable: false,
        note: "This file type (for example an old .xls/.doc/.ppt, 7z, rar, bz2 or a design file) cannot be opened here. Use save_to_drive to keep it, with createLink true if the person wants a link.",
      };
    let entries: ReturnType<typeof listArchive>;
    try {
      entries = listArchive(content, kind, filename);
    } catch (error) {
      return {
        readable: false,
        note:
          error instanceof Error
            ? error.message
            : "This archive could not be opened.",
      };
    }
    const archive = {
      kind,
      entryCount: entries.length,
      entries: entries
        .slice(0, MAX_LISTED)
        .map(({ path, size }) => ({ path, size })),
      listTruncated: entries.length > MAX_LISTED,
    };

    if (entryPath) {
      const entry = entries.find((item) => item.path === entryPath);
      if (!entry)
        return {
          readable: false,
          archive,
          note: "No file with that path is in the archive. Use a path from the list.",
        };
      if (entry.size > MAX_READ_BYTES)
        return { readable: false, archive, note: "That file is too large." };
      return {
        ...(await readContent({
          content: entry.read(),
          filename: entry.path.split("/").pop() || entry.path,
          mimeType: "application/octet-stream",
          maxChars,
          depth: depth + 1,
          logger,
        })),
        archive,
      };
    }

    // No file chosen: list everything and preview what can be read as text.
    const previews: string[] = [];
    let used = 0;
    for (const entry of entries) {
      if (used >= maxChars) break;
      const entryType = extractionTypeFor(
        entry.path,
        "application/octet-stream",
      );
      if (
        !entryType ||
        entryType.startsWith("image/") ||
        entry.size > PREVIEW_ENTRY_BYTES
      )
        continue;
      const remaining = maxChars - used;
      const part = await readContent({
        content: entry.read(),
        filename: entry.path.split("/").pop() || entry.path,
        mimeType: "application/octet-stream",
        maxChars: Math.min(remaining, 3000),
        depth: depth + 1,
        logger,
      }).catch(() => null);
      if (!part?.text) continue;
      const block = `### ${entry.path}\n${part.text}`;
      previews.push(block);
      used += block.length;
    }
    return {
      readable: true,
      archive,
      text: previews.join("\n\n") || undefined,
      truncated: used >= maxChars,
      note: "Pass entryPath to open one file inside the archive in full (pictures, PDFs, Word, Excel and text all work).",
    };
  }

  if (type.startsWith("image/")) {
    if (content.length > MAX_IMAGE_BYTES)
      return {
        readable: false,
        note: "This image is over 4 MB, too large for an AI reply to carry. Use save_to_drive to keep it, with createLink true if the person wants a link.",
      };
    return {
      readable: true,
      imageBase64: content.toString("base64"),
      imageMimeType: type,
    };
  }

  let extracted: {
    text: string;
    truncated: boolean;
    pageCount?: number;
  } | null;
  try {
    extracted =
      type === XLSX
        ? extractXlsxText(content, maxChars)
        : type === PPTX
          ? extractPptxText(content, maxChars)
          : await extractTextFromDocument(content, type, {
              maxLength: maxChars,
              logger,
            });
  } catch (error) {
    logger.warn("Could not read attachment", {
      error: error instanceof Error ? error.message : error,
    });
    extracted = null;
  }
  if (!extracted?.text.trim())
    return {
      readable: false,
      note: "No text could be read from this file (it may be a scan, protected or damaged). Use save_to_drive to keep it, with createLink true if the person wants a link.",
    };
  return {
    readable: true,
    pageCount: extracted.pageCount,
    truncated: extracted.truncated,
    text: extracted.text,
  };
}

export async function readAttachmentForMcp({
  userId,
  messageId,
  attachmentId,
  entryPath,
  maxChars = DEFAULT_CHARS,
  emailAccountId,
  emailAddress,
  logger,
}: {
  userId: string;
  messageId: string;
  attachmentId: string;
  entryPath?: string;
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
  const provider = await createMcpEmailProvider({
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
  const result = await readContent({
    content: source.content,
    filename: source.filename,
    mimeType: source.mimeType,
    maxChars,
    entryPath,
    depth: 0,
    logger,
  });
  logger.info("Read attachment", {
    size: file.size,
    readable: result.readable,
  });
  return { emailAccount, file, ...result };
}

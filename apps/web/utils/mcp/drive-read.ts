import { z } from "zod";
import { mcpAccountSelectorShape } from "@/utils/mcp/email-tools";
import { pdsCall } from "@/utils/mcp/pds";
import { resolveDriveSpace, type Base } from "@/utils/mcp/drive-folders";
import { MAX_READ_BYTES, readContent } from "@/utils/mcp/read-attachment";

const DEFAULT_CHARS = 20_000;
const MAX_CHARS = 50_000;
export const TOO_LARGE_MESSAGE =
  "That file is over 100 MB and is too large to open here.";

export const readDriveFileInputShape = {
  ...mcpAccountSelectorShape,
  spaceId: z
    .string()
    .trim()
    .min(1)
    .max(128)
    .optional()
    .describe(
      "Team space or enterprise space ID from list_drive_spaces. Leave out for your own drive space.",
    ),
  itemId: z
    .string()
    .trim()
    .min(1)
    .max(128)
    .describe("File ID (from list_drive_files)."),
  entryPath: z
    .string()
    .trim()
    .min(1)
    .max(1024)
    .optional()
    .describe(
      "For zip, tar, tar.gz and gzip files: the path of one file inside the archive to open.",
    ),
  version: z
    .string()
    .trim()
    .min(1)
    .max(256)
    .optional()
    .describe("Version ID from list_file_versions; leave out for the current."),
  maxChars: z
    .number()
    .int()
    .min(1000)
    .max(MAX_CHARS)
    .optional()
    .describe(`Text to return at most (default ${DEFAULT_CHARS}).`),
};

type FileMeta = {
  name?: string;
  type?: string;
  size?: number;
  content_type?: string;
  trashed?: boolean;
  status?: string;
};

export type DriveFileErrorCode =
  | "root"
  | "folder"
  | "not_found"
  | "too_large"
  | "upstream";

export class DriveFileError extends Error {
  code: DriveFileErrorCode;
  status?: number;

  constructor(code: DriveFileErrorCode, message: string, status?: number) {
    super(message);
    this.name = "DriveFileError";
    this.code = code;
    this.status = status;
  }
}

export async function getDriveFileMetadata({
  itemId,
  spaceId,
  ...rest
}: Omit<Base, "logger"> & { itemId: string; spaceId?: string }) {
  if (itemId === "root") throw new DriveFileError("root", "Not found.", 404);
  const space = await resolveDriveSpace({ ...rest, spaceId });
  const meta = await pdsCall<
    FileMeta & {
      file_id?: string;
      parent_file_id?: string;
      updated_at?: string;
      starred?: boolean;
      content_hash?: string;
      content_hash_name?: string;
    }
  >(
    space.driveConfig,
    "/v2/file/get",
    { drive_id: space.driveId, file_id: itemId, fields: "*" },
    space.fetchFn,
  );
  if (meta.trashed || meta.status === "trashed" || meta.status === "recycled")
    throw new DriveFileError("not_found", "Not found.", 404);
  return {
    id: itemId,
    name: meta.name ?? "file",
    kind: meta.type === "folder" ? ("folder" as const) : ("file" as const),
    size: meta.size,
    parentId: meta.parent_file_id,
    updatedAt: meta.updated_at,
    starred: meta.starred,
    contentHash: meta.content_hash,
    contentHashName: meta.content_hash_name,
  };
}

/**
 * Resolves a drive file's metadata and opens a bounded download stream without
 * exposing the underlying storage download address to callers or error paths.
 */
export async function openDriveFile({
  itemId,
  spaceId,
  maxBytes = MAX_READ_BYTES,
  excludeTrashed = false,
  signal,
  ...rest
}: Omit<Base, "logger"> & {
  itemId: string;
  spaceId?: string;
  maxBytes?: number;
  excludeTrashed?: boolean;
  signal?: AbortSignal;
}) {
  if (itemId === "root") {
    throw new DriveFileError(
      "root",
      "Pick a file; use list_drive_files to see what is in a folder.",
    );
  }
  const { emailAccount, driveConfig, driveId, fetchFn } =
    await resolveDriveSpace({ ...rest, spaceId });

  const meta = await pdsCall<FileMeta>(
    driveConfig,
    "/v2/file/get",
    { drive_id: driveId, file_id: itemId },
    fetchFn,
  );

  if (
    excludeTrashed &&
    (meta.trashed || meta.status === "trashed" || meta.status === "recycled")
  ) {
    throw new DriveFileError("not_found", "Not found.", 404);
  }
  if (meta.type === "folder") {
    throw new DriveFileError(
      "folder",
      "That is a folder. Use list_drive_files with its ID to see what is inside.",
    );
  }
  if (typeof meta.size === "number" && meta.size > maxBytes) {
    throw new DriveFileError("too_large", TOO_LARGE_MESSAGE, 413);
  }

  const download = await pdsCall<{ url?: string }>(
    driveConfig,
    "/v2/file/get_download_url",
    { drive_id: driveId, file_id: itemId, expire_sec: 600 },
    fetchFn,
  );

  if (!download.url) {
    throw new DriveFileError(
      "upstream",
      "Raven Drive did not return the file.",
    );
  }

  const stream = await fetchBoundedDownload({
    fetchFn,
    url: download.url,
    signal,
    maxBytes,
  });
  return {
    emailAccount,
    file: {
      id: itemId,
      name: meta.name ?? "file",
      mimeType: meta.content_type || "application/octet-stream",
      size: typeof meta.size === "number" ? meta.size : undefined,
    },
    stream,
  };
}

/** Downloads a whole file of a drive space, at most maxBytes; the same read the MCP tool and project copies use. */
export async function downloadDriveFile({
  maxBytes,
  ...rest
}: Parameters<typeof openDriveFile>[0] & { maxBytes: number }) {
  const {
    emailAccount,
    file: opened,
    stream,
  } = await openDriveFile({ ...rest, maxBytes });
  const content = await readStreamToBuffer(stream, maxBytes);
  return {
    emailAccount,
    content,
    file: {
      id: opened.id,
      name: opened.name,
      mimeType: opened.mimeType,
      size: content.length,
    },
  };
}

/** Opens a file in the caller's own drive space, or a team space they may use, and reads it. */
export async function readDriveFileForMcp({
  itemId,
  entryPath,
  maxChars = DEFAULT_CHARS,
  spaceId,
  logger,
  ...rest
}: Base & {
  itemId: string;
  entryPath?: string;
  maxChars?: number;
  spaceId?: string;
}) {
  const { emailAccount, file, content } = await downloadDriveFile({
    ...rest,
    itemId,
    spaceId,
    maxBytes: MAX_READ_BYTES,
  });
  const result = await readContent({
    content,
    filename: file.name,
    mimeType: file.mimeType,
    maxChars,
    entryPath,
    depth: 0,
    logger,
  });
  logger.info("Read drive file", {
    size: file.size,
    readable: result.readable,
  });
  return { emailAccount, file, ...result };
}

/** Fetches a short-lived download address and returns a size-bounded stream; the address never appears in errors. */
export async function fetchBoundedDownload({
  fetchFn,
  url,
  signal,
  maxBytes,
}: {
  fetchFn: typeof fetch;
  url: string;
  signal?: AbortSignal;
  maxBytes: number;
}) {
  let response: Response;
  try {
    response = signal ? await fetchFn(url, { signal }) : await fetchFn(url);
  } catch {
    throw new DriveFileError(
      "upstream",
      "Raven Drive could not send the file.",
    );
  }
  if (!response.ok) {
    await response.body?.cancel().catch(() => undefined);
    throw new DriveFileError(
      "upstream",
      `Raven Drive could not send the file (${response.status}).`,
      response.status,
    );
  }

  const contentLength = parseContentLength(
    response.headers.get("content-length"),
  );
  if (contentLength !== null && contentLength > maxBytes) {
    await response.body?.cancel().catch(() => undefined);
    throw new DriveFileError("too_large", TOO_LARGE_MESSAGE, 413);
  }

  return createBoundedStream(response, maxBytes);
}

function parseContentLength(header: string | null) {
  if (!header) return null;
  const trimmed = header.trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const parsed = Number(trimmed);
  return Number.isSafeInteger(parsed) ? parsed : null;
}

async function createBoundedStream(
  response: Response,
  maxBytes: number,
): Promise<ReadableStream<Uint8Array>> {
  if (!response.body) {
    const bytes = new Uint8Array(await response.arrayBuffer());
    if (bytes.byteLength > maxBytes) {
      throw new DriveFileError("too_large", TOO_LARGE_MESSAGE, 413);
    }
    return new ReadableStream<Uint8Array>({
      start(controller) {
        if (bytes.byteLength > 0) controller.enqueue(bytes);
        controller.close();
      },
    });
  }

  const reader = response.body.getReader();
  let first: ReadableStreamReadResult<Uint8Array>;
  try {
    first = await reader.read();
  } catch {
    await reader.cancel().catch(() => undefined);
    throw new DriveFileError(
      "upstream",
      "Raven Drive could not send the file.",
    );
  }

  if (first.done) {
    return new ReadableStream<Uint8Array>({
      start(controller) {
        controller.close();
      },
    });
  }

  let totalBytes = first.value.byteLength;
  if (totalBytes > maxBytes) {
    await reader.cancel().catch(() => undefined);
    throw new DriveFileError("too_large", TOO_LARGE_MESSAGE, 413);
  }

  let firstSent = false;
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (!firstSent) {
        firstSent = true;
        controller.enqueue(first.value);
        return;
      }
      let next: ReadableStreamReadResult<Uint8Array>;
      try {
        next = await reader.read();
      } catch {
        await reader.cancel().catch(() => undefined);
        controller.error(
          new DriveFileError(
            "upstream",
            "Raven Drive could not send the file.",
          ),
        );
        return;
      }
      if (next.done) {
        controller.close();
        return;
      }
      totalBytes += next.value.byteLength;
      if (totalBytes > maxBytes) {
        await reader.cancel().catch(() => undefined);
        controller.error(
          new DriveFileError("too_large", TOO_LARGE_MESSAGE, 413),
        );
        return;
      }
      controller.enqueue(next.value);
    },
    async cancel(reason) {
      await reader.cancel(reason).catch(() => undefined);
    },
  });
}

async function readStreamToBuffer(
  stream: ReadableStream<Uint8Array>,
  maxBytes: number,
) {
  const reader = stream.getReader();
  const chunks: Buffer[] = [];
  let totalBytes = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      totalBytes += value.byteLength;
      if (totalBytes > maxBytes) {
        await reader.cancel().catch(() => undefined);
        throw new DriveFileError("too_large", TOO_LARGE_MESSAGE, 413);
      }
      chunks.push(Buffer.from(value));
    }
    return Buffer.concat(chunks, totalBytes);
  } finally {
    reader.releaseLock();
  }
}

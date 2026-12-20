import { z } from "zod";
import { mcpAccountSelectorShape } from "@/utils/mcp/email-tools";
import { pdsCall } from "@/utils/mcp/pds";
import { resolveDriveSpace, type Base } from "@/utils/mcp/drive-folders";
import { MAX_READ_BYTES, readContent } from "@/utils/mcp/read-attachment";

const DEFAULT_CHARS = 20_000;
const MAX_CHARS = 50_000;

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
};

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
  if (itemId === "root")
    throw new Error(
      "Pick a file; use list_drive_files to see what is in a folder.",
    );
  const { emailAccount, driveConfig, driveId, fetchFn } =
    await resolveDriveSpace({ ...rest, spaceId });
  const meta = await pdsCall<FileMeta>(
    driveConfig,
    "/v2/file/get",
    { drive_id: driveId, file_id: itemId },
    fetchFn,
  );
  if (meta.type === "folder")
    throw new Error(
      "That is a folder. Use list_drive_files with its ID to see what is inside.",
    );
  if ((meta.size ?? 0) > MAX_READ_BYTES)
    throw new Error("That file is over 100 MB and is too large to open here.");

  const download = await pdsCall<{ url?: string }>(
    driveConfig,
    "/v2/file/get_download_url",
    { drive_id: driveId, file_id: itemId, expire_sec: 600 },
    fetchFn,
  );
  if (!download.url) throw new Error("Raven Drive did not return the file.");
  const response = await fetchFn(download.url);
  if (!response.ok)
    throw new Error(
      `Raven Drive could not send the file (${response.status}).`,
    );
  const content = Buffer.from(await response.arrayBuffer());
  if (content.length > MAX_READ_BYTES)
    throw new Error("That file is over 100 MB and is too large to open here.");

  const file = {
    id: itemId,
    name: meta.name ?? "file",
    mimeType: meta.content_type ?? "application/octet-stream",
    size: content.length,
  };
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

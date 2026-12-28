import { randomUUID } from "node:crypto";
import { z } from "zod";
import { toAbsoluteUrl } from "@/utils/branding";
import {
  getCollaboraConfig,
  isEditableFileName,
} from "@/utils/collabora/config";
import {
  getLock,
  refreshLock,
  releaseLock,
  takeLock,
} from "@/utils/collabora/lock";
import { wopiFileRef } from "@/utils/collabora/token";
import { MAX_BASE64_LENGTH, openUrlPartSource } from "@/utils/mcp/attach-draft";
import { mcpAccountSelectorShape } from "@/utils/mcp/email-tools";
import { resolveDriveSpace, type Base } from "@/utils/mcp/drive-folders";
import { PDS_MAX_FILE_BYTES, pdsCall } from "@/utils/mcp/pds";
import { saveNewVersion, SaveVersionError } from "@/utils/mcp/pds-overwrite";

export const updateDriveFileInputShape = {
  ...mcpAccountSelectorShape,
  fileId: z
    .string()
    .trim()
    .min(1)
    .max(128)
    .describe("File ID (from list_drive_files or save_to_drive)."),
  spaceId: z
    .string()
    .trim()
    .min(1)
    .max(128)
    .optional()
    .describe(
      "Team space ID from list_drive_spaces. Leave out for your own drive space.",
    ),
  contentBase64: z
    .string()
    .min(1)
    .max(MAX_BASE64_LENGTH)
    .optional()
    .describe(
      "The new content of the whole file as base64 (only for small files; use url for larger ones).",
    ),
  url: z
    .string()
    .trim()
    .url()
    .optional()
    .describe("Public https link that downloads the new content directly."),
};

export const UPDATE_OPEN_MESSAGE =
  "Somebody has this file open in the editor right now, so it was not changed. Ask them to close it, or try again in a few minutes.";

export const UPDATE_CHANGED_MESSAGE =
  "The file was changed by somebody else while it was being updated, so nothing was written. Read it again and try again.";

const LOCK_SECONDS = 120;
const RENEW_EVERY_MS = 30_000;

/**
 * Writes new content into an existing Raven Drive file as its newest version;
 * the older version stays in the drive and the file keeps its link, place and
 * name.
 */
export async function updateDriveFileForMcp({
  fileId,
  spaceId,
  contentBase64,
  url,
  logger,
  ...rest
}: Base & {
  fileId: string;
  spaceId?: string;
  contentBase64?: string;
  url?: string;
}) {
  if (Number(Boolean(contentBase64)) + Number(Boolean(url)) !== 1)
    throw new Error("Give exactly one source: contentBase64 or url.");

  const space = await resolveDriveSpace({ ...rest, spaceId });
  const ref = wopiFileRef(space.driveId, fileId);
  const holder = `mcp-update:${randomUUID()}`;
  const taken = await takeLock(ref, holder, LOCK_SECONDS);
  if (!taken.ok) {
    logger.info("Did not update a drive file that is open in the editor");
    return { updated: false as const, message: UPDATE_OPEN_MESSAGE };
  }

  let meta: DriveMeta;
  let source: { size: number; chunks: AsyncIterable<Uint8Array> };
  let saved: { name?: string };
  let closeDownload: (() => Promise<void>) | undefined;
  const renew = setInterval(() => {
    refreshLock(ref, holder, LOCK_SECONDS).catch(() => undefined);
  }, RENEW_EVERY_MS);
  try {
    meta = await pdsCall<DriveMeta>(
      space.driveConfig,
      "/v2/file/get",
      { drive_id: space.driveId, file_id: fileId, fields: "*" },
      space.fetchFn,
    );
    if (meta.trashed || meta.type === "folder") throw new Error("Not found.");

    if (contentBase64) {
      source = bufferSource(Buffer.from(contentBase64, "base64"));
    } else {
      const opened = await urlSource(url!);
      closeDownload = opened.cancel;
      source = opened;
    }
    if (source.size > PDS_MAX_FILE_BYTES)
      throw new Error(
        `Files must be ${PDS_MAX_FILE_BYTES / (1024 * 1024)} MB or smaller.`,
      );

    saved = await saveNewVersion({
      config: space.driveConfig,
      driveId: space.driveId,
      fileId,
      size: source.size,
      body: source.chunks,
      fetchFn: space.fetchFn,
      logger,
      expectedUpdatedAt: meta.updated_at,
      beforeComplete: async () => {
        if ((await getLock(ref)) !== holder)
          throw new SaveVersionError(
            "conflict",
            "The lock changed while saving; nothing was saved.",
          );
      },
    });
  } catch (error) {
    if (error instanceof SaveVersionError && error.code === "conflict") {
      logger.info(
        "Did not update a drive file that was opened during the write",
      );
      return { updated: false as const, message: UPDATE_OPEN_MESSAGE };
    }
    if (error instanceof SaveVersionError && error.code === "changed") {
      logger.info("Did not update a drive file that changed during the write");
      return { updated: false as const, message: UPDATE_CHANGED_MESSAGE };
    }
    throw error;
  } finally {
    clearInterval(renew);
    await closeDownload?.();
    await releaseLock(ref, holder).catch(() => undefined);
  }

  const name = saved.name ?? meta.name ?? "file";
  const account = space.emailAccount.id;
  const spaceQuery = `space=${encodeURIComponent(space.driveId)}`;
  const folder =
    meta.parent_file_id && meta.parent_file_id !== "root"
      ? `&folder=${encodeURIComponent(meta.parent_file_id)}`
      : "";
  const drivePath = `/${account}/storage/raven-drive`;
  logger.info("Updated a drive file", { size: source.size });
  return {
    updated: true as const,
    emailAccount: space.emailAccount,
    file: { id: fileId, name, size: source.size },
    driveUrl: toAbsoluteUrl(
      `${drivePath}?${spaceQuery}${folder}&file=${encodeURIComponent(fileId)}`,
    ),
    ...(getCollaboraConfig() && isEditableFileName(name)
      ? {
          editUrl: toAbsoluteUrl(
            `${drivePath}/edit/${encodeURIComponent(fileId)}${space.spaceKind === "team" ? `?${spaceQuery}` : ""}`,
          ),
        }
      : {}),
  };
}

function bufferSource(content: Buffer) {
  return {
    size: content.length,
    chunks: (async function* () {
      if (content.length) yield content;
    })(),
  };
}

async function urlSource(url: string) {
  const opened = await openUrlPartSource(url, PDS_MAX_FILE_BYTES);
  return {
    size: opened.size,
    cancel: opened.cancel,
    chunks: (async function* () {
      for (;;) {
        const chunk = await opened.read();
        if (chunk === null) return;
        yield chunk;
      }
    })(),
  };
}

type DriveMeta = {
  name?: string;
  type?: string;
  parent_file_id?: string;
  trashed?: boolean;
  updated_at?: string;
};

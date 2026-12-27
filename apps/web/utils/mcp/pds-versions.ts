import { randomUUID } from "node:crypto";
import { z } from "zod";
import { refreshLock, releaseLock, takeLock } from "@/utils/collabora/lock";
import { wopiFileRef } from "@/utils/collabora/token";
import prisma from "@/utils/prisma";
import { mcpAccountSelectorShape } from "@/utils/mcp/email-tools";
import { pdsCall } from "@/utils/mcp/pds";
import { resolveDriveSpace, type Base } from "@/utils/mcp/drive-folders";
import { DriveFileError, fetchBoundedDownload } from "@/utils/mcp/drive-read";
import { MAX_READ_BYTES, readContent } from "@/utils/mcp/read-attachment";

const PAGE_SIZE_DEFAULT = 50;
const PAGE_SIZE_MAX = 100;
const MAX_SCAN_PAGES = 50;
const DEFAULT_CHARS = 20_000;
const RESTORE_LOCK_SECONDS = 30;
const RENEW_EVERY_MS = 10_000;
const ALREADY_CURRENT = "This version is already current.";
const FILE_CHANGED = "The file changed, so nothing was restored. Try again.";
const EDITOR_LOCK_SECONDS = 60;

export const RESTORE_OPEN_MESSAGE =
  "Somebody has this file open in the editor right now, so no version was restored. Ask them to close it, or try again in a few minutes.";

export const listFileVersionsInputShape = {
  ...mcpAccountSelectorShape,
  spaceId: z
    .string()
    .trim()
    .min(1)
    .max(128)
    .optional()
    .describe("Team space ID from list_drive_spaces. Leave out for your own."),
  itemId: z.string().trim().min(1).max(128).describe("File ID."),
  marker: z
    .string()
    .trim()
    .min(1)
    .max(512)
    .optional()
    .describe("next_marker of the previous page."),
  limit: z.number().int().min(1).max(PAGE_SIZE_MAX).optional(),
};

export const restoreFileVersionInputShape = {
  ...mcpAccountSelectorShape,
  spaceId: listFileVersionsInputShape.spaceId,
  itemId: listFileVersionsInputShape.itemId,
  versionId: z
    .string()
    .trim()
    .min(1)
    .max(256)
    .describe("Version ID from list_file_versions."),
};

type RawRevision = {
  revision_id?: string;
  revision_version?: number | string;
  size?: number;
  created_at?: string;
  creator_id?: string;
  is_latest_version?: boolean;
  revision_create_reason?: string;
};

export type DriveFileVersion = {
  id: string;
  version?: number | string;
  size?: number;
  createdAt?: string;
  createdBy?: string;
  isLatest: boolean;
  reason?: string;
};

type VersionBase = Omit<Base, "logger"> & {
  itemId: string;
  spaceId?: string;
};

const inFlightRestores = new Map<string, Promise<RestoreResult>>();
// Holders of the restore lock while Redis cannot be reached, under the same names.
const processLocks = new Map<string, string>();

type RestoreResult = {
  restored: boolean;
  message?: string;
  current?: DriveFileVersion;
  previous?: DriveFileVersion;
};

export async function listFileVersions({
  marker,
  limit = PAGE_SIZE_DEFAULT,
  ...rest
}: VersionBase & { marker?: string; limit?: number }) {
  const space = await openFileSpace(rest);
  const page = await listRevisionPage(space, rest.itemId, marker, limit);
  const names = await creatorNames(page.items.map((v) => v.creator_id));
  return {
    emailAccount: space.emailAccount,
    versions: page.items.map((raw) => toVersion(raw, names)),
    nextMarker: page.next_marker || undefined,
  };
}

/** Opens one version of a file as a bounded stream; the download address stays on the server. */
export async function openFileVersion({
  versionId,
  signal,
  maxBytes = Number.MAX_SAFE_INTEGER,
  ...rest
}: VersionBase & {
  versionId: string;
  signal?: AbortSignal;
  maxBytes?: number;
}) {
  const space = await openFileSpace(rest);
  const raw = await findVersion(space, rest.itemId, versionId);
  if (typeof raw.size === "number" && raw.size > maxBytes)
    throw new DriveFileError("too_large", TOO_LARGE, 413);

  const download = await pdsCall<{ download_url?: string; url?: string }>(
    space.driveConfig,
    "/v2/file/get_revision",
    {
      drive_id: space.driveId,
      file_id: rest.itemId,
      revision_id: versionId,
    },
    space.fetchFn,
  );
  const url = download.download_url ?? download.url;
  if (!url)
    throw new DriveFileError(
      "upstream",
      "Raven Drive did not return the file.",
    );
  const stream = await fetchBoundedDownload({
    fetchFn: space.fetchFn,
    url,
    signal,
    maxBytes,
  });
  return {
    emailAccount: space.emailAccount,
    file: {
      id: rest.itemId,
      name: space.file.name ?? "file",
      mimeType: space.file.content_type || "application/octet-stream",
      size: raw.size,
    },
    version: toVersion(raw, new Map()),
    stream,
  };
}

/**
 * Makes an older version the newest one. The older version stays in the list.
 * Works on the file as it is now and answers which version is current after.
 * Two calls for the same version at once share one restore.
 */
export function restoreFileVersion({
  versionId,
  ...rest
}: VersionBase & { versionId: string }) {
  const key = [
    rest.userId,
    rest.emailAccountId ?? rest.emailAddress ?? "",
    rest.spaceId ?? "",
    rest.itemId,
    versionId,
  ].join("\u0000");
  const running = inFlightRestores.get(key);
  if (running) return running;
  const run = doRestore({ versionId, ...rest }).finally(() => {
    inFlightRestores.delete(key);
  });
  inFlightRestores.set(key, run);
  return run;
}

export async function readDriveFileVersionForMcp({
  versionId,
  maxChars = DEFAULT_CHARS,
  logger,
  entryPath,
  ...rest
}: Base &
  VersionBase & {
    versionId: string;
    maxChars?: number;
    entryPath?: string;
  }) {
  const { emailAccount, file, stream } = await openFileVersion({
    ...rest,
    versionId,
    maxBytes: MAX_READ_BYTES,
  });
  const content = Buffer.from(await new Response(stream).arrayBuffer());
  const result = await readContent({
    content,
    filename: file.name,
    mimeType: file.mimeType,
    maxChars,
    entryPath,
    depth: 0,
    logger,
  });
  logger.info("Read drive file version", { readable: result.readable });
  return { emailAccount, file: { ...file, size: content.length }, ...result };
}

async function doRestore({
  versionId,
  ...rest
}: VersionBase & { versionId: string }): Promise<RestoreResult> {
  const space = await openFileSpace(rest);
  await findVersion(space, rest.itemId, versionId);

  const restoreLock = `drive-restore:${space.driveId}:${rest.itemId}`;
  const holder = `restore:${randomUUID()}`;
  const kind = await takeRestoreLock(restoreLock, holder);
  if (!kind) {
    const current = await currentVersion(space, rest.itemId);
    return {
      restored: false,
      message: FILE_CHANGED,
      current,
      previous: current,
    };
  }

  const editorRef = wopiFileRef(space.driveId, rest.itemId);
  const editorHolder = `mcp-restore:${randomUUID()}`;
  const renew = setInterval(() => {
    if (kind === "redis")
      refreshLock(restoreLock, holder, RESTORE_LOCK_SECONDS).catch(
        () => undefined,
      );
    refreshLock(editorRef, editorHolder, EDITOR_LOCK_SECONDS).catch(
      () => undefined,
    );
  }, RENEW_EVERY_MS);
  try {
    // Only when Redis is away for the restore lock too can nobody have the file open.
    const editor = await takeLock(
      editorRef,
      editorHolder,
      EDITOR_LOCK_SECONDS,
    ).catch((error) => {
      if (kind === "redis") throw error;
      return { ok: true as const };
    });
    if (!editor.ok) {
      const current = await currentVersion(space, rest.itemId);
      return {
        restored: false,
        message: RESTORE_OPEN_MESSAGE,
        current,
        previous: current,
      };
    }
    try {
      return await restoreNewest(space, rest.itemId, versionId);
    } finally {
      await releaseLock(editorRef, editorHolder).catch(() => undefined);
    }
  } finally {
    clearInterval(renew);
    await giveBackRestoreLock(restoreLock, holder);
  }
}

async function restoreNewest(
  space: Space,
  itemId: string,
  versionId: string,
): Promise<RestoreResult> {
  const wanted = await findVersion(space, itemId, versionId);
  const newest = await readNewest(space, itemId);
  const previous = newest ? toVersion(newest, new Map()) : undefined;
  if (wanted.is_latest_version || newest?.revision_id === versionId)
    return {
      restored: false,
      message: ALREADY_CURRENT,
      current: previous,
      previous,
    };

  await pdsCall(
    space.driveConfig,
    "/v2/file/restore_revision",
    {
      drive_id: space.driveId,
      file_id: itemId,
      revision_id: versionId,
    },
    space.fetchFn,
    { retryable: false },
  );
  // The restore has happened; a failed follow-up read must not report it as failed.
  const newestNow = await readNewest(space, itemId).catch(() => undefined);
  return {
    restored: true,
    current: newestNow ? toVersion(newestNow, new Map()) : undefined,
    previous,
  };
}

async function currentVersion(space: Space, itemId: string) {
  const newest = await readNewest(space, itemId).catch(() => undefined);
  return newest ? toVersion(newest, new Map()) : undefined;
}

async function takeRestoreLock(name: string, holder: string) {
  const taken = await takeLock(name, holder, RESTORE_LOCK_SECONDS).catch(
    () => undefined,
  );
  if (taken) return taken.ok ? ("redis" as const) : false;
  if (processLocks.has(name)) return false;
  processLocks.set(name, holder);
  return "process" as const;
}

async function giveBackRestoreLock(name: string, holder: string) {
  if (processLocks.get(name) === holder) processLocks.delete(name);
  await releaseLock(name, holder).catch(() => undefined);
}

const NOT_YOUR_SPACE = "That space is not one of your team spaces.";
const TOO_LARGE = "That version is too large to open here.";

/** The same access check as opening the file: own space or a team space of the caller, a live file, not a folder. */
async function openFileSpace({ itemId, spaceId, ...rest }: VersionBase) {
  if (itemId === "root") throw new DriveFileError("root", "Not found.", 404);
  const space = await resolveDriveSpace({ ...rest, spaceId }).catch((error) => {
    if (error instanceof Error && error.message.startsWith(NOT_YOUR_SPACE))
      throw notFound();
    throw error;
  });
  let file: {
    name?: string;
    type?: string;
    content_type?: string;
    trashed?: boolean;
    status?: string;
  };
  try {
    file = await pdsCall(
      space.driveConfig,
      "/v2/file/get",
      { drive_id: space.driveId, file_id: itemId },
      space.fetchFn,
    );
  } catch (error) {
    if ((error as { status?: number }).status === 404) throw notFound();
    throw error;
  }
  if (
    file.type === "folder" ||
    file.trashed ||
    file.status === "trashed" ||
    file.status === "recycled"
  )
    throw notFound();
  return { ...space, file };
}

type Space = Awaited<ReturnType<typeof openFileSpace>>;

async function listRevisionPage(
  space: Space,
  itemId: string,
  marker: string | undefined,
  limit: number,
) {
  try {
    const page = await pdsCall<{
      items?: RawRevision[];
      next_marker?: string;
    }>(
      space.driveConfig,
      "/v2/file/list_revision",
      {
        drive_id: space.driveId,
        file_id: itemId,
        limit,
        ...(marker ? { marker } : {}),
      },
      space.fetchFn,
    );
    const items = (page.items ?? []).filter((item) => !!item.revision_id);
    const marked = items.some((v) => v.is_latest_version);
    // A page without a marked newest version starts with the current one.
    if (!marker && items.length && !marked)
      items[0] = { ...items[0], is_latest_version: true };
    return { items, next_marker: page.next_marker };
  } catch (error) {
    if ((error as { status?: number }).status === 404) throw notFound();
    throw error;
  }
}

async function readNewest(space: Space, itemId: string) {
  return (await listRevisionPage(space, itemId, undefined, 1)).items[0];
}

/** A version id only counts when this file's own list holds it. */
async function findVersion(space: Space, itemId: string, versionId: string) {
  let marker: string | undefined;
  for (let pages = 0; pages < MAX_SCAN_PAGES; pages++) {
    const page = await listRevisionPage(space, itemId, marker, PAGE_SIZE_MAX);
    const hit = page.items.find((v) => v.revision_id === versionId);
    if (hit) return hit;
    if (!page.next_marker) break;
    marker = page.next_marker;
  }
  throw notFound();
}

function toVersion(
  raw: RawRevision,
  names: Map<string, string>,
): DriveFileVersion {
  return {
    id: String(raw.revision_id),
    version: raw.revision_version,
    size: typeof raw.size === "number" ? raw.size : undefined,
    createdAt: raw.created_at,
    createdBy: raw.creator_id ? names.get(raw.creator_id) : undefined,
    isLatest: raw.is_latest_version === true,
    reason: raw.revision_create_reason,
  };
}

async function creatorNames(ids: (string | undefined)[]) {
  const unique = [...new Set(ids.filter((id): id is string => !!id))];
  const names = new Map<string, string>();
  if (!unique.length) return names;
  const [users, members] = await Promise.all([
    prisma.user.findMany({
      where: { pdsUserId: { in: unique } },
      select: { pdsUserId: true, name: true },
    }),
    prisma.orgTeamMember.findMany({
      where: { pdsUserId: { in: unique } },
      select: {
        pdsUserId: true,
        member: { select: { emailAccount: { select: { name: true } } } },
      },
    }),
  ]);
  for (const m of members) {
    const name = m.member.emailAccount.name?.trim();
    if (m.pdsUserId && name) names.set(m.pdsUserId, name);
  }
  for (const u of users) {
    const name = u.name?.trim();
    if (u.pdsUserId && name) names.set(u.pdsUserId, name);
  }
  return names;
}

function notFound() {
  return new DriveFileError("not_found", "Not found.", 404);
}

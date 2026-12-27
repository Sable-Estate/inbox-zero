import { createHash } from "node:crypto";
import {
  PDS_MAX_FILE_BYTES,
  pdsCall,
  putPart,
  renewPartUploadUrl,
  type PdsConfig,
} from "@/utils/mcp/pds";
import { PDS_PART_BYTES } from "@/utils/mcp/pds-browser";
import { wopiFileRef } from "@/utils/collabora/token";
import { redis } from "@/utils/redis";
import type { Logger } from "@/utils/logger";

const LAST_SAVE_SECONDS = 60 * 60;

type PartInfo = { part_number: number; upload_url?: string };

export class SaveVersionError extends Error {
  code: "empty" | "too_large" | "cut_off" | "too_long" | "conflict" | "changed";
  constructor(code: SaveVersionError["code"], message: string) {
    super(message);
    this.name = "SaveVersionError";
    this.code = code;
  }
}

/**
 * Writes new content to the SAME file: the drive's create call with this
 * file's id, then the parts, then complete. The drive keeps the older version;
 * links, place and name stay. The body is read once, one 8 MB part at a time.
 * Nothing becomes visible until complete, so a body that stops early or runs
 * long leaves the old content in place.
 *
 * Right before complete the file's time is read again. If it is not the one
 * the caller checked at the start (`expectedUpdatedAt`, by default the time
 * read here), or either time is missing, somebody else may have changed the
 * file during the upload: nothing is written and the save fails with code
 * "changed", unless the file now holds exactly this content, which is
 * answered as saved (`unchanged`). That is known from the drive's SHA-1, or
 * from the size and hash of the last save, which are kept for an hour so a
 * repeated save after a lost answer works without a SHA-1.
 */
export async function saveNewVersion({
  config,
  driveId,
  fileId,
  size,
  body,
  fetchFn = fetch,
  sleepFn = (ms) => new Promise<void>((resolve) => setTimeout(resolve, ms)),
  logger,
  beforeComplete,
  expectedUpdatedAt,
}: {
  config: PdsConfig;
  driveId: string;
  fileId: string;
  /** The announced length of the body (Content-Length). */
  size: number;
  body: ReadableStream<Uint8Array> | AsyncIterable<Uint8Array>;
  fetchFn?: typeof fetch;
  sleepFn?: (ms: number) => Promise<void>;
  logger?: Logger;
  /** Runs once all parts are up; throwing stops the save before it becomes visible. */
  beforeComplete?: () => Promise<void>;
  /** The file's time as the caller checked it at the start. */
  expectedUpdatedAt?: string;
}) {
  if (!Number.isSafeInteger(size) || size <= 0)
    throw new SaveVersionError("empty", "There is no content to save.");
  if (size > PDS_MAX_FILE_BYTES)
    throw new SaveVersionError(
      "too_large",
      `Files must be ${PDS_MAX_FILE_BYTES / (1024 * 1024)} MB or smaller.`,
    );

  const meta = await pdsCall<{
    name?: string;
    type?: string;
    parent_file_id?: string;
    content_type?: string;
    updated_at?: string;
  }>(
    config,
    "/v2/file/get",
    { drive_id: driveId, file_id: fileId, fields: "*" },
    fetchFn,
    {
      logger,
      sleepFn,
    },
  );
  if (meta.type === "folder") throw new Error("That is a folder, not a file.");

  const total = Math.ceil(size / PDS_PART_BYTES);
  const created = await pdsCall<{
    upload_id?: string;
    part_info_list?: PartInfo[];
  }>(
    config,
    "/v2/file/create",
    {
      drive_id: driveId,
      file_id: fileId,
      parent_file_id: meta.parent_file_id ?? "root",
      name: meta.name ?? "file",
      type: "file",
      size,
      content_type: meta.content_type || "application/octet-stream",
      part_info_list: Array.from({ length: total }, (_, i) => ({
        part_number: i + 1,
      })),
    },
    fetchFn,
    { retryable: false, logger },
  );
  if (!created.upload_id)
    throw new Error("Raven Drive did not return an upload address.");
  const uploadId = created.upload_id;
  const urls = new Map(
    (created.part_info_list ?? []).flatMap((part) =>
      part.upload_url ? [[part.part_number, part.upload_url] as const] : [],
    ),
  );

  const digest = createHash("sha1");
  let partNumber = 0;
  let received = 0;
  for await (const chunk of partsOf(body)) {
    partNumber++;
    received += chunk.length;
    digest.update(chunk);
    if (received > size)
      throw new SaveVersionError(
        "too_long",
        "The content is longer than announced; nothing was saved.",
      );
    let url =
      urls.get(partNumber) ??
      (await renewPartUploadUrl({
        config,
        driveId,
        fileId,
        uploadId,
        partNumber,
        fetchFn,
        logger,
      }));
    let put = await putPart({
      url,
      chunk,
      fetchFn,
      sleepFn,
      logger,
      partNumber,
    });
    if (!put.ok && put.status === 403) {
      url = await renewPartUploadUrl({
        config,
        driveId,
        fileId,
        uploadId,
        partNumber,
        fetchFn,
        logger,
      });
      put = await putPart({ url, chunk, fetchFn, sleepFn, logger, partNumber });
    }
    if (!put.ok)
      throw new Error(`Raven Drive refused the file upload (${put.status}).`);
  }
  if (received !== size)
    throw new SaveVersionError(
      "cut_off",
      "The content was cut off; nothing was saved.",
    );

  await beforeComplete?.();

  const now = await pdsCall<StoredMeta>(
    config,
    "/v2/file/get",
    { drive_id: driveId, file_id: fileId, fields: "*" },
    fetchFn,
    { logger, sleepFn },
  );
  const sha1 = digest.digest("hex");
  const before = instantOf(expectedUpdatedAt ?? meta.updated_at);
  const after = instantOf(now.updated_at);
  if (!before || !after || before !== after) {
    if (await holdsContent(now, { driveId, fileId, size, sha1 }))
      return { name: now.name, size: now.size, unchanged: true };
    throw new SaveVersionError(
      "changed",
      "The file was changed while saving; nothing was saved.",
    );
  }

  await rememberSave({ driveId, fileId, size, sha1 });
  return pdsCall<{ name?: string; size?: number; unchanged?: boolean }>(
    config,
    "/v2/file/complete",
    { drive_id: driveId, file_id: fileId, upload_id: uploadId },
    fetchFn,
    { retryable: false, logger },
  );
}

type StoredMeta = {
  name?: string;
  size?: number;
  updated_at?: string;
  content_hash?: string;
  content_hash_name?: string;
};

/** Whether the drive's content hash is the SHA-1 (hex) of the given content. */
export function storedContentIs(
  meta: { content_hash?: string; content_hash_name?: string },
  sha1Hex: string,
) {
  const name = meta.content_hash_name?.toLowerCase();
  if (!meta.content_hash || (name && name !== "sha1")) return false;
  return meta.content_hash.toLowerCase() === sha1Hex;
}

/** Reads a body to its end without keeping it: its length and SHA-1 (hex). */
export async function measureBody(
  body: ReadableStream<Uint8Array> | AsyncIterable<Uint8Array>,
) {
  const digest = createHash("sha1");
  let length = 0;
  for await (const chunk of body as AsyncIterable<Uint8Array>) {
    digest.update(chunk);
    length += chunk.length;
  }
  return { length, sha1: digest.digest("hex") };
}

type SaveMark = { driveId: string; fileId: string; size: number; sha1: string };

async function rememberSave({ driveId, fileId, size, sha1 }: SaveMark) {
  await redis
    .set(saveKey(driveId, fileId), `${size}:${sha1}`, { ex: LAST_SAVE_SECONDS })
    .catch(() => undefined);
}

/**
 * Whether the drive's file holds exactly this content: by its SHA-1, or, when
 * the drive gives none, by the size and hash of the last save.
 */
export async function holdsContent(
  meta: StoredMeta,
  { driveId, fileId, size, sha1 }: SaveMark,
) {
  if (storedContentIs(meta, sha1)) return true;
  if (hasSha1(meta) || meta.size !== size) return false;
  const kept = await redis
    .get<string>(saveKey(driveId, fileId))
    .catch(() => null);
  return kept === `${size}:${sha1}`;
}

function hasSha1(meta: StoredMeta) {
  const name = meta.content_hash_name?.toLowerCase();
  return !!meta.content_hash && (!name || name === "sha1");
}

function saveKey(driveId: string, fileId: string) {
  return `wopi-last-save:${wopiFileRef(driveId, fileId)}`;
}

function instantOf(value: string | undefined) {
  const time = value ? Date.parse(value) : Number.NaN;
  return Number.isNaN(time) ? 0 : time;
}

async function* partsOf(
  body: ReadableStream<Uint8Array> | AsyncIterable<Uint8Array>,
) {
  let pending: Uint8Array[] = [];
  let length = 0;
  for await (const chunk of body as AsyncIterable<Uint8Array>) {
    pending.push(chunk);
    length += chunk.length;
    while (length >= PDS_PART_BYTES) {
      const all = joinChunks(pending, length);
      yield all.subarray(0, PDS_PART_BYTES);
      const rest = all.subarray(PDS_PART_BYTES);
      pending = rest.length ? [rest] : [];
      length = rest.length;
    }
  }
  if (length > 0) yield joinChunks(pending, length);
}

function joinChunks(chunks: Uint8Array[], length: number) {
  if (chunks.length === 1) return chunks[0];
  const out = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.length;
  }
  return out;
}

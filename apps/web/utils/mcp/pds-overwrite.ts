import {
  PDS_MAX_FILE_BYTES,
  pdsCall,
  putPart,
  renewPartUploadUrl,
  type PdsConfig,
} from "@/utils/mcp/pds";
import { PDS_PART_BYTES } from "@/utils/mcp/pds-browser";
import type { Logger } from "@/utils/logger";

type PartInfo = { part_number: number; upload_url?: string };

export class SaveVersionError extends Error {
  code: "empty" | "too_large" | "cut_off" | "too_long" | "conflict";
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
  }>(config, "/v2/file/get", { drive_id: driveId, file_id: fileId }, fetchFn, {
    logger,
    sleepFn,
  });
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

  let partNumber = 0;
  let received = 0;
  for await (const chunk of partsOf(body)) {
    partNumber++;
    received += chunk.length;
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
  return pdsCall<{ name?: string; size?: number }>(
    config,
    "/v2/file/complete",
    { drive_id: driveId, file_id: fileId, upload_id: uploadId },
    fetchFn,
    { retryable: false, logger },
  );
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

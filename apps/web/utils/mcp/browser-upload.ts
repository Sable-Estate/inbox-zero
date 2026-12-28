import { createHash, randomUUID } from "node:crypto";
import { redis } from "@/utils/redis";
import { PDS_PART_BYTES } from "@/utils/mcp/pds-browser";
import {
  findExistingFile,
  pdsCall,
  putPart,
  renewPartUploadUrl,
} from "@/utils/mcp/pds";
import {
  addCompletedUploadPart,
  deleteOwnedUploadLedgerEntry,
  getUploadLedgerEntry,
  markUploadUploaded,
  replaceUploadedWithReservation,
  reserveUploadSlot,
  saveUploadLedgerEntry,
  uploadLedgerKey,
  type UploadLedgerEntry,
} from "@/utils/mcp/upload-ledger";
import { resolveDriveSpace, type Base } from "@/utils/mcp/drive-folders";

const BROWSER_UPLOAD_TTL_SECONDS = 24 * 60 * 60;
const MAX_PARTS = 10_000;

type BrowserUploadRecord = {
  userId: string;
  emailAccountId: string;
  spaceId: string;
  folderId: string;
  name: string;
  size: number;
  mimeType: string;
  partHashes: string[];
  ledgerKey: string;
  upload_id: string;
};

type CreateBrowserUploadInput = Base & {
  spaceId?: string;
  folderId?: string;
  name: string;
  size: number;
  mimeType: string;
  partHashes: string[];
};

export function contentHashFromPartHashes(partHashes: string[]) {
  return createHash("sha256").update(partHashes.join("\n")).digest("hex");
}

export async function createBrowserUpload(input: CreateBrowserUploadInput) {
  validateUpload(input);
  const space = await resolveDriveSpace(input);
  const contentHash = contentHashFromPartHashes(input.partHashes);
  const ledgerKey = uploadLedgerKey({
    personKey: input.userId,
    driveId: space.driveId,
    parentFileId: input.folderId || "root",
    name: input.name,
    contentHash,
  });
  const token = randomUUID();
  let entry: Awaited<ReturnType<typeof getUploadLedgerEntry>> = null;
  let reservationAttempted = false;
  let saved = false;
  try {
    entry = await getUploadLedgerEntry(ledgerKey);
    if (entry?.status === "creating")
      throw new Error(
        "This file is already being uploaded. Try again shortly.",
      );
    if (entry?.status === "uploaded") {
      const existing = await pdsCall<{
        file_id?: string;
        status?: string;
        size?: number;
        parent_file_id?: string;
        trashed?: boolean;
      }>(
        space.driveConfig,
        "/v2/file/get",
        { drive_id: space.driveId, file_id: entry.fileId },
        space.fetchFn,
      );
      const available =
        existing.file_id &&
        existing.status !== "uploading" &&
        existing.status !== "trashed" &&
        existing.status !== "recycled" &&
        !existing.trashed &&
        existing.size === input.size &&
        (existing.parent_file_id || "root") === (input.folderId || "root");
      if (!available) {
        reservationAttempted = true;
        if (
          !(await replaceUploadedWithReservation(
            ledgerKey,
            entry.uploadId,
            token,
          ))
        )
          throw new Error(
            "This file is already being uploaded. Try again shortly.",
          );
        entry = null;
      }
    }
    if (!entry) {
      reservationAttempted = true;
      if (!(await reserveUploadSlot(ledgerKey, token)))
        throw new Error(
          "This file is already being uploaded. Try again shortly.",
        );
      const quota = await pdsCall<{ used_size?: number; total_size?: number }>(
        space.driveConfig,
        "/v2/drive/get",
        { drive_id: space.driveId },
        space.fetchFn,
      );
      if (
        typeof quota.used_size === "number" &&
        typeof quota.total_size === "number" &&
        quota.used_size + input.size > quota.total_size
      )
        throw new Error("There is not enough room in this drive space.");
      const created = await pdsCall<{
        file_id?: string;
        upload_id?: string;
      }>(
        space.driveConfig,
        "/v2/file/create",
        {
          drive_id: space.driveId,
          parent_file_id: input.folderId || "root",
          name: input.name,
          type: "file",
          size: input.size,
          content_type: input.mimeType,
          check_name_mode: "auto_rename",
          part_info_list: input.partHashes.map((_, index) => ({
            part_number: index + 1,
          })),
        },
        space.fetchFn,
        { retryable: false, logger: input.logger },
      );
      if (!created.file_id || !created.upload_id)
        throw new Error("Raven Drive did not start the upload.");
      entry = {
        fileId: created.file_id,
        uploadId: created.upload_id,
        size: input.size,
        completedParts: [],
        status: "uploading",
      };
      if (!(await saveUploadLedgerEntry(ledgerKey, entry, token)))
        throw new Error(
          "This file is already being uploaded. Try again shortly.",
        );
      saved = true;
    }
  } finally {
    if (!saved && reservationAttempted)
      await deleteOwnedUploadLedgerEntry(ledgerKey, { token });
  }

  if (!entry) throw new Error("Upload not found.");

  const uploadId = randomUUID();
  const record: BrowserUploadRecord = {
    userId: input.userId,
    emailAccountId: input.emailAccountId || "",
    spaceId: space.driveId,
    folderId: input.folderId || "root",
    name: input.name,
    size: input.size,
    mimeType: input.mimeType,
    partHashes: input.partHashes,
    ledgerKey,
    upload_id: entry.uploadId,
  };
  await redis.set(browserUploadKey(uploadId), record, {
    ex: BROWSER_UPLOAD_TTL_SECONDS,
  });
  input.logger.info("Started browser drive upload", {
    parts: input.partHashes.length,
    resumedParts: entry.completedParts.length,
  });
  return resultFor(uploadId, space.driveId, entry, input.partHashes);
}

export async function uploadBrowserPart(
  input: Base & {
    uploadId: string;
    partNumber: number;
    partHash: string;
    content: Buffer;
  },
) {
  const { record, entry, space } = await authorizeUpload(input);
  const expectedHash = record.partHashes[input.partNumber - 1];
  if (
    input.partNumber < 1 ||
    input.partNumber > record.partHashes.length ||
    expectedHash !== input.partHash ||
    createHash("sha256").update(input.content).digest("hex") !== expectedHash
  )
    throw new Error("Part content does not match this upload.");
  const expectedBytes =
    input.partNumber === record.partHashes.length
      ? record.size - PDS_PART_BYTES * (record.partHashes.length - 1)
      : PDS_PART_BYTES;
  if (input.content.length !== expectedBytes)
    throw new Error("Part content does not match this upload.");
  if (entry.completedParts.includes(input.partNumber))
    return { completedParts: entry.completedParts };

  const uploadUrl = await renewPartUploadUrl({
    config: space.driveConfig,
    driveId: space.driveId,
    fileId: entry.fileId,
    uploadId: entry.uploadId,
    partNumber: input.partNumber,
    fetchFn: space.fetchFn,
    logger: input.logger,
  });
  const response = await putPart({
    url: uploadUrl,
    chunk: input.content,
    fetchFn: space.fetchFn,
    logger: input.logger,
    partNumber: input.partNumber,
    sleepFn: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  });
  if (!response.ok) throw new Error("Raven Drive refused this file part.");
  const updated = await addCompletedUploadPart(
    record.ledgerKey,
    input.partNumber,
    entry.uploadId,
  );
  if (!updated) throw new Error("Upload not found.");
  input.logger.info("Uploaded browser drive part", {
    completed: updated.completedParts.length,
    total: record.partHashes.length,
  });
  return { completedParts: updated.completedParts };
}

export async function completeBrowserUpload(
  input: Base & { uploadId: string },
) {
  const { record, entry, space } = await authorizeUpload(input);
  if (entry.status !== "uploaded") {
    if (entry.completedParts.length !== record.partHashes.length)
      throw new Error("Some file parts are still missing.");
    let providerFinished = false;
    try {
      await pdsCall(
        space.driveConfig,
        "/v2/file/complete",
        {
          drive_id: space.driveId,
          file_id: entry.fileId,
          upload_id: entry.uploadId,
        },
        space.fetchFn,
        { retryable: false, logger: input.logger },
      );
      providerFinished = true;
    } catch (error) {
      const existing = await findExistingFile({
        config: space.driveConfig,
        driveId: space.driveId,
        fileId: entry.fileId,
        expectedSize: record.size,
        fetchFn: space.fetchFn,
        logger: input.logger,
      });
      if (!existing) throw error;
      providerFinished = true;
    }
    const updated = await markUploadUploaded(record.ledgerKey, entry.uploadId);
    if (!updated) {
      if (providerFinished)
        return { fileId: entry.fileId, spaceId: space.driveId };
      throw new Error("Upload not found.");
    }
    entry.status = updated.status;
  }
  input.logger.info("Completed browser drive upload", { size: record.size });
  return { fileId: entry.fileId, spaceId: space.driveId };
}

async function authorizeUpload(input: Base & { uploadId: string }) {
  const record = await redis.get<BrowserUploadRecord>(
    browserUploadKey(input.uploadId),
  );
  if (!record || record.userId !== input.userId)
    throw new Error("Upload not found.");
  const space = await resolveDriveSpace({
    ...input,
    spaceId: record.spaceId,
    emailAccountId: record.emailAccountId || input.emailAccountId,
  });
  if (space.driveId !== record.spaceId) throw new Error("Upload not found.");
  const entry = await getUploadLedgerEntry(record.ledgerKey);
  if (
    !entry ||
    entry.status === "creating" ||
    !record.upload_id ||
    entry.uploadId !== record.upload_id
  )
    throw new Error("Upload not found.");
  return { record, entry, space };
}

function resultFor(
  uploadId: string,
  spaceId: string,
  entry: UploadLedgerEntry,
  partHashes: string[],
) {
  return {
    uploadId,
    spaceId,
    partHashes,
    completedParts: entry.completedParts,
    status: entry.status,
  };
}

function validateUpload(input: CreateBrowserUploadInput) {
  if (!Number.isSafeInteger(input.size) || input.size < 0)
    throw new Error("The file size is invalid.");
  if (input.partHashes.length < 1 || input.partHashes.length > MAX_PARTS)
    throw new Error("A file can have at most 10,000 parts.");
  if (
    input.partHashes.length !==
    Math.max(1, Math.ceil(input.size / PDS_PART_BYTES))
  )
    throw new Error("The file parts do not match its size.");
  if (input.partHashes.some((hash) => !/^[a-f0-9]{64}$/.test(hash)))
    throw new Error("The file part hashes are invalid.");
}

function browserUploadKey(uploadId: string) {
  return `pds-browser-upload:${uploadId}`;
}

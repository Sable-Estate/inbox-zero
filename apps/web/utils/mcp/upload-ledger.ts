import { createHash } from "node:crypto";
import { redis } from "@/utils/redis";

/**
 * One small Redis record per in-progress (or recently finished) Raven Drive
 * upload, keyed by who is saving what where. Lets a repeated save pick up
 * where an earlier attempt stopped instead of starting over or making a
 * second copy. Kept for 24 hours; after that a repeat just uploads again.
 */
const TTL_SECONDS = 24 * 60 * 60;

export type UploadLedgerEntry = {
  fileId: string;
  uploadId: string;
  size: number;
  completedParts: number[];
  partUrls: Record<number, string>;
  status: "uploading" | "uploaded";
};

export function uploadLedgerKey({
  personKey,
  driveId,
  parentFileId,
  name,
  contentHash,
}: {
  personKey: string;
  driveId: string;
  parentFileId: string;
  name: string;
  contentHash: string;
}): string {
  const hash = createHash("sha256")
    .update([personKey, driveId, parentFileId, name, contentHash].join("\0"))
    .digest("hex");
  return `pds-upload:${hash}`;
}

export function contentHashOf(content: Buffer): string {
  return createHash("sha256").update(content).digest("hex");
}

export async function getUploadLedgerEntry(
  key: string,
): Promise<UploadLedgerEntry | null> {
  return redis.get<UploadLedgerEntry>(key);
}

export async function saveUploadLedgerEntry(
  key: string,
  entry: UploadLedgerEntry,
): Promise<void> {
  await redis.set(key, entry, { ex: TTL_SECONDS });
}

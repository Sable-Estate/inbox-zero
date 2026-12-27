import { createHash } from "node:crypto";
import { redis } from "@/utils/redis";

/**
 * One small Redis record per in-progress (or recently finished) Raven Drive
 * upload, keyed by who is saving what where. Lets a repeated save pick up
 * where an earlier attempt stopped instead of starting over or making a
 * second copy. Kept for 24 hours; after that a repeat just uploads again.
 *
 * Signed part-upload URLs are bearer credentials for writing into the drive,
 * so they are never part of this record — a part always fetches a fresh one.
 */
const TTL_SECONDS = 24 * 60 * 60;

/** How long a `{status: "creating"}` placeholder holds the key for one caller. */
const RESERVATION_TTL_SECONDS = 60;

export type UploadLedgerEntry = {
  fileId: string;
  uploadId: string;
  size: number;
  completedParts: number[];
  status: "uploading" | "uploaded";
};

/** A placeholder that reserves the key while `/v2/file/create` is in flight. */
export type ReservingLedgerEntry = { status: "creating" };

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
): Promise<UploadLedgerEntry | ReservingLedgerEntry | null> {
  return redis.get<UploadLedgerEntry | ReservingLedgerEntry>(key);
}

export async function saveUploadLedgerEntry(
  key: string,
  entry: UploadLedgerEntry,
): Promise<void> {
  await redis.set(key, entry, { ex: TTL_SECONDS });
}

export async function addCompletedUploadPart(
  key: string,
  partNumber: number,
): Promise<UploadLedgerEntry | null> {
  const result = await redis.eval<string[], UploadLedgerEntry | string | null>(
    `-- op: upload-part
local value = redis.call("GET", KEYS[1])
if not value then return nil end
local entry = cjson.decode(value)
if entry["status"] == "creating" then return nil end
local part = tonumber(ARGV[1])
for _, completed in ipairs(entry["completedParts"]) do
  if completed == part then return cjson.encode(entry) end
end
table.insert(entry["completedParts"], part)
table.sort(entry["completedParts"])
redis.call("SET", KEYS[1], cjson.encode(entry), "EX", ARGV[2])
return cjson.encode(entry)`,
    [key],
    [String(partNumber), String(TTL_SECONDS)],
  );
  return parseLedgerEntry(result);
}

export async function markUploadUploaded(
  key: string,
): Promise<UploadLedgerEntry | null> {
  const result = await redis.eval<string[], UploadLedgerEntry | string | null>(
    `-- op: upload-finish
local value = redis.call("GET", KEYS[1])
if not value then return nil end
local entry = cjson.decode(value)
if entry["status"] == "creating" then return nil end
entry["status"] = "uploaded"
redis.call("SET", KEYS[1], cjson.encode(entry), "EX", ARGV[1])
return cjson.encode(entry)`,
    [key],
    [String(TTL_SECONDS)],
  );
  return parseLedgerEntry(result);
}

function parseLedgerEntry(
  result: UploadLedgerEntry | string | null,
): UploadLedgerEntry | null {
  if (!result) return null;
  const entry = typeof result === "string" ? JSON.parse(result) : result;
  return {
    ...entry,
    completedParts: Array.isArray(entry.completedParts)
      ? entry.completedParts
      : [],
  };
}

/** Reserves the key for a fresh create; false when someone else already holds it. */
export async function reserveUploadSlot(key: string): Promise<boolean> {
  const result = await redis.set(
    key,
    { status: "creating" } satisfies ReservingLedgerEntry,
    { nx: true, ex: RESERVATION_TTL_SECONDS },
  );
  return result !== null;
}

/** Resets the key to "creating" when the caller already owns this upload (e.g. the stored file is gone). */
export async function markCreating(key: string): Promise<void> {
  await redis.set(key, { status: "creating" } satisfies ReservingLedgerEntry, {
    ex: RESERVATION_TTL_SECONDS,
  });
}

export async function replaceUploadedWithReservation(
  key: string,
): Promise<boolean> {
  const result = await redis.eval<string[], number>(
    `local value = redis.call("GET", KEYS[1])
if not value then return 0 end
local entry = cjson.decode(value)
if entry["status"] ~= "uploaded" then return 0 end
redis.call("SET", KEYS[1], ARGV[1], "EX", ARGV[2])
return 1`,
    [key],
    [
      JSON.stringify({ status: "creating" } satisfies ReservingLedgerEntry),
      String(RESERVATION_TTL_SECONDS),
    ],
  );
  return result === 1;
}

/** Frees a reservation that never became a real entry (e.g. `/v2/file/create`'s reply was lost), so a retry is not stuck waiting on it. */
export async function clearUploadLedgerEntry(key: string): Promise<void> {
  await redis.del(key);
}

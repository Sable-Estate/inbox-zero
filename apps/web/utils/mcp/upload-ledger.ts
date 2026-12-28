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
const RESERVATION_TTL_SECONDS = 60;

export type UploadLedgerEntry = {
  fileId: string;
  uploadId: string;
  size: number;
  completedParts: number[];
  status: "uploading" | "uploaded";
};

export type ReservingLedgerEntry = { status: "creating"; token?: string };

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
  const entry = await redis.get<UploadLedgerEntry | ReservingLedgerEntry>(key);
  if (!entry || entry.status === "creating") return entry;
  return normalizeUploadEntry(entry);
}

export async function saveUploadLedgerEntry(
  key: string,
  entry: UploadLedgerEntry,
  token?: string,
  staleUploadId?: string,
): Promise<boolean> {
  const result = await redis.eval<string[], number>(
    `-- op: upload-save
local value = redis.call("GET", KEYS[1])
local next = cjson.decode(ARGV[1])
if value then
  local current = cjson.decode(value)
  if current["status"] == "creating" then
    if ARGV[3] == "" or current["token"] ~= ARGV[3] then return 0 end
  elseif current["uploadId"] == next["uploadId"] then
    next["completedParts"] = current["completedParts"]
    if current["status"] == "uploaded" then next["status"] = "uploaded" end
  elseif current["status"] ~= "uploaded" or ARGV[4] == "" or current["uploadId"] ~= ARGV[4] then
    return 0
  end
end
redis.call("SET", KEYS[1], cjson.encode(next), "EX", ARGV[2])
return 1`,
    [key],
    [
      JSON.stringify(entry),
      String(TTL_SECONDS),
      token ?? "",
      staleUploadId ?? "",
    ],
  );
  return result === 1;
}

export async function addCompletedUploadPart(
  key: string,
  partNumber: number,
  uploadId: string,
): Promise<UploadLedgerEntry | null> {
  const result = await redis.eval<string[], UploadLedgerEntry | string | null>(
    `-- op: upload-part
local value = redis.call("GET", KEYS[1])
if not value then return nil end
local entry = cjson.decode(value)
if entry["status"] == "creating" or entry["uploadId"] ~= ARGV[3] then return nil end
local part = tonumber(ARGV[1])
for _, completed in ipairs(entry["completedParts"]) do
  if completed == part then return cjson.encode(entry) end
end
table.insert(entry["completedParts"], part)
table.sort(entry["completedParts"])
redis.call("SET", KEYS[1], cjson.encode(entry), "EX", ARGV[2])
return cjson.encode(entry)`,
    [key],
    [String(partNumber), String(TTL_SECONDS), uploadId],
  );
  return parseLedgerEntry(result);
}

export async function markUploadUploaded(
  key: string,
  uploadId: string,
): Promise<UploadLedgerEntry | null> {
  const result = await redis.eval<string[], UploadLedgerEntry | string | null>(
    `-- op: upload-finish
local value = redis.call("GET", KEYS[1])
if not value then return nil end
local entry = cjson.decode(value)
if entry["status"] == "creating" or entry["uploadId"] ~= ARGV[2] then return nil end
entry["status"] = "uploaded"
redis.call("SET", KEYS[1], cjson.encode(entry), "EX", ARGV[1])
return cjson.encode(entry)`,
    [key],
    [String(TTL_SECONDS), uploadId],
  );
  return parseLedgerEntry(result);
}

export async function reserveUploadSlot(
  key: string,
  token: string,
): Promise<boolean> {
  const result = await redis.eval<string[], number>(
    `-- op: upload-reserve
local value = redis.call("GET", KEYS[1])
if value then
  local current = cjson.decode(value)
  if current["status"] == "creating" and current["token"] == ARGV[2] then return 1 end
  return 0
end
redis.call("SET", KEYS[1], ARGV[1], "EX", ARGV[3])
return 1`,
    [key],
    [
      JSON.stringify({
        status: "creating",
        token,
      } satisfies ReservingLedgerEntry),
      token,
      String(RESERVATION_TTL_SECONDS),
    ],
  );
  return result === 1;
}

export async function replaceUploadedWithReservation(
  key: string,
  uploadId: string,
  token: string,
): Promise<boolean> {
  const result = await redis.eval<string[], number>(
    `-- op: upload-reset
local value = redis.call("GET", KEYS[1])
if not value then return 0 end
local entry = cjson.decode(value)
if entry["status"] == "creating" then
  if entry["token"] == ARGV[4] then return 1 end
  return 0
end
if entry["status"] ~= "uploaded" or entry["uploadId"] ~= ARGV[3] then return 0 end
redis.call("SET", KEYS[1], ARGV[1], "EX", ARGV[2])
return 1`,
    [key],
    [
      JSON.stringify({
        status: "creating",
        token,
      } satisfies ReservingLedgerEntry),
      String(RESERVATION_TTL_SECONDS),
      uploadId,
      token,
    ],
  );
  return result === 1;
}

export async function deleteOwnedUploadLedgerEntry(
  key: string,
  owner: { token?: string; uploadId?: string },
): Promise<void> {
  await redis.eval<string[], number>(
    `-- op: upload-delete
local value = redis.call("GET", KEYS[1])
if not value then return 0 end
local entry = cjson.decode(value)
if ARGV[2] ~= "" then
  if entry["status"] == "uploaded" or entry["uploadId"] ~= ARGV[2] then return 0 end
elseif entry["status"] ~= "creating" or ARGV[1] == "" or entry["token"] ~= ARGV[1] then
  return 0
end
redis.call("DEL", KEYS[1])
return 1`,
    [key],
    [owner.token ?? "", owner.uploadId ?? ""],
  );
}

function parseLedgerEntry(
  result: UploadLedgerEntry | string | null,
): UploadLedgerEntry | null {
  if (!result) return null;
  const entry = typeof result === "string" ? JSON.parse(result) : result;
  return normalizeUploadEntry(entry);
}

function normalizeUploadEntry(entry: UploadLedgerEntry): UploadLedgerEntry {
  return {
    ...entry,
    completedParts: Array.isArray(entry.completedParts)
      ? entry.completedParts
      : [],
  };
}

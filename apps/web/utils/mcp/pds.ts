import { createHash, createHmac, randomUUID } from "node:crypto";
import { PDS_PART_BYTES } from "@/utils/mcp/pds-browser";
import {
  addCompletedUploadPart,
  contentHashOf,
  deleteOwnedUploadLedgerEntry,
  getUploadLedgerEntry,
  markUploadUploaded,
  replaceUploadedWithReservation,
  reserveUploadSlot,
  saveUploadLedgerEntry,
  uploadLedgerKey,
  type UploadLedgerEntry,
} from "@/utils/mcp/upload-ledger";
import type { Logger } from "@/utils/logger";

/**
 * Alibaba Cloud Drive and Photo Service (PDS) client: upload a file with an
 * AccessKey pair and make a share link. Settings come from environment
 * variables so the key never sits in code:
 *
 *   PDS_DOMAIN_ID plus ONE way to sign in:
 *     - PDS_API_KEY (the drive's own user key; sent as a Bearer token; it
 *       acts as that user, so PDS_USER_ID is not needed), or
 *     - PDS_ACCESS_KEY_ID + PDS_ACCESS_KEY_SECRET (Alibaba Cloud AccessKey
 *       pair: finds each person's own drive user and personal space, creating
 *       the space with PDS_USER_QUOTA_GB (default 5) when they have none)
 *   PDS_DRIVE_ID / PDS_USER_ID (optional fixed drive and owner)
 *   PDS_EMAIL_ALIASES (optional: mailbox=driveEmail pairs, comma separated)
 *   PDS_PARENT_FILE_ID (optional folder id, default "root")
 *   PDS_ENDPOINT (optional, default https://<domain>.api.aliyunpds.com)
 *   PDS_SHARE_BASE_URL (optional, default https://drive.gfmwy.com/s/)
 *   PDS_TEAM_QUOTA_GB (optional, default 50: the size limit sent for every
 *     new team space; PDS treats a missing limit as unlimited)
 */
export type PdsConfig = {
  domainId: string;
  apiKey?: string;
  accessKeyId?: string;
  accessKeySecret?: string;
  driveId?: string;
  userId?: string;
  parentFileId: string;
  endpoint: string;
  shareBaseUrl: string;
};

export const PDS_MAX_FILE_BYTES = 100 * 1024 * 1024;

export function getPdsConfig(
  env: Record<string, string | undefined> = process.env,
): PdsConfig | null {
  const domainId = env.PDS_DOMAIN_ID?.trim();
  const apiKey = env.PDS_API_KEY?.trim() || undefined;
  const accessKeyId = env.PDS_ACCESS_KEY_ID?.trim() || undefined;
  const accessKeySecret = env.PDS_ACCESS_KEY_SECRET?.trim() || undefined;
  const driveId = env.PDS_DRIVE_ID?.trim() || undefined;
  const userId = env.PDS_USER_ID?.trim() || undefined;
  if (!domainId) return null;
  const hasAccessKey = Boolean(accessKeyId && accessKeySecret);
  if (!apiKey && !hasAccessKey) return null;
  const endpoint = (
    env.PDS_ENDPOINT?.trim() || `https://${domainId}.api.aliyunpds.com`
  ).replace(/\/+$/, "");
  if (!endpoint.startsWith("https://"))
    throw new Error("PDS_ENDPOINT must use https.");
  return {
    domainId,
    apiKey,
    accessKeyId,
    accessKeySecret,
    driveId,
    userId,
    parentFileId: env.PDS_PARENT_FILE_ID?.trim() || "root",
    endpoint,
    shareBaseUrl: getPdsShareBaseUrl(env),
  };
}

export function getPdsShareBaseUrl(
  env: Record<string, string | undefined> = process.env,
) {
  return env.PDS_SHARE_BASE_URL?.trim() || "https://drive.gfmwy.com/s/";
}

export function signPdsRequest({
  config,
  path,
  bodyMd5,
  date,
}: {
  config: { accessKeyId: string; accessKeySecret: string };
  path: string;
  bodyMd5: string;
  date: string;
}) {
  const stringToSign = [
    "POST",
    "application/json",
    bodyMd5,
    "application/json; charset=UTF-8",
    date,
    path,
  ].join("\n");
  const signature = createHmac("sha1", config.accessKeySecret)
    .update(stringToSign, "utf8")
    .digest("base64");
  return `acs ${config.accessKeyId}:${signature}`;
}

type FetchLike = typeof fetch;

const RETRYABLE_STATUS = new Set([429, 500, 502, 503, 504]);
const RETRY_BACKOFF_MS = [1000, 2000, 4000];
const MAX_RETRIES = 3;
/** Retry-After is honoured up to this long; anything past it is capped, never trusted blindly. */
const MAX_RETRY_AFTER_MS = 30_000;

/** A refused call whose body names a specific, recognizable reason (e.g. a name clash on move, or not found). */
export class PdsKnownRefusal extends Error {
  code: string;
  status: number;
  constructor(code: string, message: string, status: number) {
    super(message);
    this.name = "PdsKnownRefusal";
    this.code = code;
    this.status = status;
  }
}

/**
 * Posts one PDS call. On 429 or 5xx it waits as `Retry-After` says (capped at
 * 30s), or 1/2/4 seconds, and tries again up to 3 times. Pass `retryable:
 * false` for a call whose side effect must never run twice without an
 * explicit check first (file create, file complete) — those throw on the
 * first refusal instead. Retries are logged with the attempt and status only,
 * never with the request body or path's identifying details.
 */
export async function pdsCall<T>(
  config: PdsConfig,
  path: string,
  body: Record<string, unknown>,
  fetchFn: FetchLike,
  {
    retryable = true,
    sleepFn = defaultSleep,
    logger,
  }: {
    retryable?: boolean;
    sleepFn?: (ms: number) => Promise<void>;
    logger?: Logger;
  } = {},
): Promise<T> {
  const payload = JSON.stringify({ domain_id: config.domainId, ...body });
  const bodyMd5 = createHash("md5").update(payload, "utf8").digest("base64");

  for (let attempt = 0; ; attempt++) {
    const date = new Date().toUTCString();
    const response = await fetchFn(`${config.endpoint}${path}`, {
      method: "POST",
      headers: {
        Accept: "application/json",
        "Content-Type": "application/json; charset=UTF-8",
        "Content-MD5": bodyMd5,
        Date: date,
        Authorization: authHeader(config, path, bodyMd5, date),
      },
      body: payload,
      redirect: "error",
      signal: AbortSignal.timeout(60_000),
    });
    if (response.ok) {
      // Some calls (restore, trash) succeed with an empty body.
      const raw = await response.text();
      return (raw.trim() ? JSON.parse(raw) : {}) as T;
    }
    // The response can echo the string to sign; keep only a short summary.
    const text = (await response.text().catch(() => "")).slice(0, 200);
    const code = parseErrorCode(text);
    if (code)
      throw new PdsKnownRefusal(
        code,
        `Raven Drive refused the request (${response.status} on ${path}): ${text}`,
        response.status,
      );
    const canRetry =
      retryable &&
      RETRYABLE_STATUS.has(response.status) &&
      attempt < MAX_RETRIES;
    if (!canRetry)
      throw Object.assign(
        new Error(
          `Raven Drive refused the request (${response.status} on ${path}): ${text}`,
        ),
        { status: response.status },
      );
    const wait =
      retryAfterMs(response.headers.get("retry-after")) ??
      RETRY_BACKOFF_MS[attempt] ??
      RETRY_BACKOFF_MS.at(-1)!;
    logger?.warn("Raven Drive call slowed down", {
      attempt: attempt + 1,
      status: response.status,
    });
    await sleepFn(wait);
  }
}

/** The drive to save into: the configured one, or the user's personal drive. */
export async function resolvePdsDriveId(
  config: PdsConfig,
  fetchFn: FetchLike = fetch,
): Promise<string> {
  if (config.driveId) return config.driveId;
  if (!config.apiKey)
    throw new Error("No Raven Drive is selected for this request.");
  const result = await pdsCall<{
    items?: { drive_id: string; drive_type?: string; owner_type?: string }[];
  }>(config, "/v2/drive/list_my_drives", {}, fetchFn);
  const items = result.items ?? [];
  const personal =
    items.find((d) => d.drive_type === "normal" || d.owner_type === "user") ??
    items[0];
  if (!personal?.drive_id)
    throw new Error("Raven Drive did not list a personal drive for this key.");
  return personal.drive_id;
}

/** A file source read front-to-back once, part sized chunks at a time, never held whole in memory. */
export type PdsUploadSource = {
  size: number;
  /** A stand-in for the content hash when hashing the whole file first would defeat the memory saving. */
  contentHash: string;
  /** Returns the next chunk, or null at the end. Sequential only; a resumed call reads from the start again. */
  read(): Promise<Uint8Array | null>;
};

/**
 * Uploads a file in 8 MB parts, resuming from wherever an earlier attempt on
 * the same person + drive + folder + name + content left off (tracked in the
 * upload ledger for 24 hours). A repeat of the same save, within that window
 * and while the earlier file is still there, returns that file instead of
 * uploading again; a different file sharing the same name still gets its own
 * drive-assigned name via check_name_mode: auto_rename.
 *
 * `content` may be a `Buffer` (email attachments, base64 content — already in
 * memory) or a `PdsUploadSource` (a link download, read and uploaded one part
 * at a time so a 100 MB file never sits whole in memory). A Redis outage
 * degrades to a plain upload: the file still saves, it just cannot resume a
 * later retry.
 */
export async function uploadToPds({
  config,
  name,
  content,
  mimeType,
  parentFileId,
  personKey,
  fetchFn = fetch,
  logger,
  sleepFn = defaultSleep,
}: {
  config: PdsConfig;
  name: string;
  content: Buffer | PdsUploadSource;
  mimeType: string;
  parentFileId?: string;
  /** Who is saving this file — scopes the ledger and outcome 2's dedup. */
  personKey: string;
  fetchFn?: FetchLike;
  logger?: Logger;
  sleepFn?: (ms: number) => Promise<void>;
}) {
  const size = Buffer.isBuffer(content) ? content.length : content.size;
  if (size > PDS_MAX_FILE_BYTES)
    throw new Error(
      `Files must be ${PDS_MAX_FILE_BYTES / (1024 * 1024)} MB or smaller.`,
    );

  const driveId = await resolvePdsDriveId(config, fetchFn);
  const folderId = parentFileId || config.parentFileId;
  // Link saves join only on final address and size: a changing address creates
  // two files, while changed bytes of the same size can still mix, as before.
  const contentHash = Buffer.isBuffer(content)
    ? contentHashOf(content)
    : content.contentHash;
  const key = uploadLedgerKey({
    personKey,
    driveId,
    parentFileId: folderId,
    name,
    contentHash,
  });

  const token = randomUUID();
  const claimBudget = { waits: 0 };

  for (;;) {
    const claim = await claimOrWaitForEntry({
      key,
      token,
      sleepFn,
      budget: claimBudget,
    });
    let entry = claim.entry;
    let staleUploadId: string | undefined;

    if (entry?.status === "uploaded") {
      const existing = await findExistingFile({
        config,
        driveId,
        fileId: entry.fileId,
        expectedSize: entry.size,
        fetchFn,
        logger,
        sleepFn,
      });
      if (existing)
        return { driveId, fileId: entry.fileId, name, size: entry.size };
      try {
        if (
          !(await replaceUploadedWithReservation(key, entry.uploadId, token))
        ) {
          await waitForClaim(claimBudget, sleepFn);
          continue;
        }
      } catch {
        // A lost reset reply leaves only this stale record eligible for replacement.
        staleUploadId = entry.uploadId;
      }
      entry = null;
    }

    const partUrls: Record<number, string> = {};
    let initialSaveNeeded = false;

    if (!entry) {
      let created: CreateFileResponse;
      try {
        created = await pdsCall<CreateFileResponse>(
          config,
          "/v2/file/create",
          {
            drive_id: driveId,
            parent_file_id: folderId,
            name,
            type: "file",
            size,
            content_type: mimeType,
            check_name_mode: "auto_rename",
            part_info_list: Array.from({ length: partCount(size) }, (_, i) => ({
              part_number: i + 1,
            })),
          },
          fetchFn,
          { retryable: false, logger },
        );
        if (!created.file_id || !created.upload_id)
          throw new Error("Raven Drive did not return an upload address.");
      } catch (err) {
        // An uncompleted file stays unlisted until the provider clears it.
        await deleteOwnedUploadLedgerEntry(key, { token }).catch(
          () => undefined,
        );
        throw err;
      }
      Object.assign(partUrls, partUrlsFrom(created.part_info_list));
      entry = {
        fileId: created.file_id,
        uploadId: created.upload_id,
        size,
        completedParts: [],
        status: "uploading",
      };
      let saved: boolean | undefined;
      try {
        saved = await saveUploadLedgerEntry(key, entry, token, staleUploadId);
      } catch {
        initialSaveNeeded = true;
      }
      if (saved === false) {
        // Do not complete this upload; an uncompleted upload stays unlisted and
        // the provider clears it. Its signed URLs and stale id are discarded.
        await waitForClaim(claimBudget, sleepFn);
        continue;
      }
    }

    try {
      await uploadRemainingParts({
        config,
        driveId,
        parts: partsFrom(content, size),
        size,
        entry,
        key,
        token,
        partUrls,
        initialSaveNeeded,
        staleUploadId,
        fetchFn,
        logger,
        sleepFn,
      });
    } catch (err) {
      if (err instanceof UploadRecordLost)
        return recoverLostUpload({
          config,
          driveId,
          entry: err.entry,
          name,
          size,
          fetchFn,
          logger,
          sleepFn,
        });
      const existing = await findExistingFile({
        config,
        driveId,
        fileId: entry.fileId,
        expectedSize: size,
        fetchFn,
        logger,
        sleepFn,
      });
      if (existing)
        return {
          driveId,
          fileId: entry.fileId,
          name: existing.name ?? name,
          size: existing.size ?? size,
        };
      throw err;
    }

    // Ownership is checked immediately before complete. A later loss cannot be
    // undone, so this attempt still returns the file it finished.
    const current = await getUploadLedgerEntry(key).catch(() => undefined);
    if (current && recordIsForeign(current, entry, token, staleUploadId))
      return recoverLostUpload({
        config,
        driveId,
        entry: current,
        name,
        size,
        fetchFn,
        logger,
        sleepFn,
      });

    let completed: { name?: string; size?: number };
    try {
      completed = await pdsCall<{ name?: string; size?: number }>(
        config,
        "/v2/file/complete",
        { drive_id: driveId, file_id: entry.fileId, upload_id: entry.uploadId },
        fetchFn,
        { retryable: false, logger },
      );
    } catch (err) {
      const existing = await findExistingFile({
        config,
        driveId,
        fileId: entry.fileId,
        expectedSize: size,
        fetchFn,
        logger,
        sleepFn,
      });
      if (!existing) throw err;
      completed = { name: existing.name, size: existing.size };
    }

    const result = {
      driveId,
      fileId: entry.fileId,
      name: completed.name ?? name,
      size: completed.size ?? size,
    };
    entry.status = "uploaded";
    const finished = await markUploadUploaded(key, entry.uploadId).catch(
      () => null,
    );
    if (!finished)
      await saveUploadLedgerEntry(key, entry, token, staleUploadId).catch(
        () => undefined,
      );
    return result;
  }
}

export async function createPdsShareLink({
  config,
  fileId,
  driveId,
  expiresInDays,
  expiration,
  password,
  fetchFn = fetch,
  now = new Date(),
}: {
  config: PdsConfig;
  fileId: string;
  driveId?: string;
  expiresInDays: number;
  expiration?: string;
  password?: string;
  fetchFn?: FetchLike;
  now?: Date;
}) {
  const resolvedDriveId = driveId ?? (await resolvePdsDriveId(config, fetchFn));
  const expiresAt = expiration
    ? new Date(expiration)
    : new Date(now.getTime() + expiresInDays * 86_400_000);
  const share = await pdsCall<{ share_id: string; share_pwd?: string }>(
    config,
    "/v2/share_link/create",
    {
      drive_id: resolvedDriveId,
      ...(config.userId ? { user_id: config.userId } : {}),
      file_id_list: [fileId],
      expiration: expiresAt.toISOString(),
      ...(password ? { share_pwd: password } : {}),
    },
    fetchFn,
  );
  if (!share.share_id)
    throw new Error("Raven Drive did not return a share link.");
  const base = config.shareBaseUrl.endsWith("/")
    ? config.shareBaseUrl
    : `${config.shareBaseUrl}/`;
  return {
    shareId: share.share_id,
    url: `${base}${share.share_id}`,
    password: share.share_pwd || undefined,
    expiresAt: expiresAt.toISOString(),
  };
}

const GB = 1024 * 1024 * 1024;

export function getUserQuotaBytes(
  env: Record<string, string | undefined> = process.env,
) {
  const gb = Number.parseFloat(env.PDS_USER_QUOTA_GB ?? "");
  return Math.round((Number.isFinite(gb) && gb > 0 ? gb : 5) * GB);
}

/** Team spaces always get an explicit size: PDS treats a missing total_size as unlimited. */
export function getTeamQuotaBytes(
  env: Record<string, string | undefined> = process.env,
) {
  const gb = Number.parseFloat(env.PDS_TEAM_QUOTA_GB ?? "");
  return Math.round((Number.isFinite(gb) && gb > 0 ? gb : 50) * GB);
}

/** The drive account email for a mailbox (aliases cover different domains). */
export function driveEmailFor(
  email: string,
  env: Record<string, string | undefined> = process.env,
) {
  const wanted = email.trim().toLowerCase();
  for (const pair of (env.PDS_EMAIL_ALIASES ?? "").split(",")) {
    const [from, to] = pair
      .split("=")
      .map((part) => part?.trim().toLowerCase());
    if (from && to && from === wanted) return to;
  }
  return wanted;
}

/**
 * Finds the person's own drive account and personal space, and creates the
 * space (with the standard quota) when none exists yet. Never touches anyone
 * else's space and never raises or lowers an existing quota.
 *
 * A stored drive user id is used as is. Without one, the drive account is
 * found by address, and only when canMatchByAddress confirms the address.
 */
export async function ensureUserSpace({
  config,
  email,
  storedUserId,
  canMatchByAddress,
  quotaBytes = getUserQuotaBytes(),
  fetchFn = fetch,
  env = process.env,
}: {
  config: PdsConfig;
  email: string;
  storedUserId?: string | null;
  canMatchByAddress: (pdsUserId: string) => Promise<boolean>;
  quotaBytes?: number;
  fetchFn?: FetchLike;
  env?: Record<string, string | undefined>;
}) {
  if (!config.accessKeyId || !config.accessKeySecret)
    throw new Error("The Raven Drive admin key is not set up.");
  const adminConfig = { ...config, apiKey: undefined };
  const driveEmail = driveEmailFor(email, env);

  const user = storedUserId
    ? { user_id: storedUserId, nick_name: undefined }
    : await findUserByAddress({
        adminConfig,
        driveEmail,
        canMatchByAddress,
        fetchFn,
      });

  const drives = await pdsCall<{ items?: { drive_id: string }[] }>(
    adminConfig,
    "/v2/drive/list",
    { owner: user.user_id, owner_type: "user", limit: 10 },
    fetchFn,
  );
  const existing = drives.items?.[0];
  if (existing?.drive_id)
    return { userId: user.user_id, driveId: existing.drive_id, created: false };

  const created = await pdsCall<{ drive_id: string }>(
    adminConfig,
    "/v2/drive/create",
    {
      drive_name: `${user.nick_name || driveEmail} personal space`.slice(
        0,
        128,
      ),
      owner: user.user_id,
      owner_type: "user",
      drive_type: "normal",
      total_size: quotaBytes,
      default: true,
    },
    fetchFn,
  );
  if (!created.drive_id)
    throw new Error("Raven Drive did not create a personal space.");
  return { userId: user.user_id, driveId: created.drive_id, created: true };
}

/**
 * Polls `/v2/task/get_async_task` for up to 30 seconds (outcome 4: a move,
 * trash or restore the drive finishes later). Returns the last known status;
 * the caller decides what "still running past 30s" means for its own answer.
 */
export async function pollAsyncTask({
  config,
  asyncTaskId,
  fetchFn = fetch,
  sleepFn = defaultSleep,
  logger,
  maxWaitMs = 30_000,
}: {
  config: PdsConfig;
  asyncTaskId: string;
  fetchFn?: FetchLike;
  sleepFn?: (ms: number) => Promise<void>;
  logger?: Logger;
  maxWaitMs?: number;
}): Promise<"succeeded" | "failed" | "running"> {
  const waits = [1000, 2000, 4000, 8000, 15_000];
  let waited = 0;
  for (let attempt = 0; ; attempt++) {
    const task = await pdsCall<{ status?: string }>(
      config,
      "/v2/task/get_async_task",
      { async_task_id: asyncTaskId },
      fetchFn,
      { logger },
    );
    if (task.status === "Succeed") return "succeeded";
    if (task.status === "Failed") return "failed";
    const wait = waits[attempt] ?? waits.at(-1)!;
    if (waited + wait > maxWaitMs) return "running";
    waited += wait;
    await sleepFn(wait);
  }
}

// --- helpers below (AGENTS.md: helper functions go at the bottom) ---

function defaultSleep(ms: number) {
  return new Promise<void>((resolve) => setTimeout(resolve, ms));
}

/** Retry-After as seconds or an HTTP date, capped at 30s; null when absent, unparsable, or already past. */
function retryAfterMs(header: string | null): number | null {
  if (!header) return null;
  const seconds = Number(header);
  const ms = Number.isFinite(seconds)
    ? seconds * 1000
    : (() => {
        const at = Date.parse(header);
        return Number.isFinite(at) ? at - Date.now() : null;
      })();
  return ms === null ? null : Math.min(Math.max(0, ms), MAX_RETRY_AFTER_MS);
}

function authHeader(
  config: PdsConfig,
  path: string,
  bodyMd5: string,
  date: string,
) {
  if (config.apiKey) return `Bearer ${config.apiKey}`;
  return signPdsRequest({
    config: {
      accessKeyId: config.accessKeyId!,
      accessKeySecret: config.accessKeySecret!,
    },
    path,
    bodyMd5,
    date,
  });
}

// Codes a caller may want to react to instead of treating as a generic failure.
const KNOWN_REFUSAL_CODES = new Set(["AlreadyExist"]);

/** A recognizable refusal reason (e.g. `{"code":"AlreadyExist"}`), if the body names one we handle. */
function parseErrorCode(text: string): string | undefined {
  try {
    const parsed = JSON.parse(text) as { code?: string; Code?: string };
    const code = parsed.code || parsed.Code;
    return code && KNOWN_REFUSAL_CODES.has(code) ? code : undefined;
  } catch {
    return;
  }
}

type PartInfo = { part_number: number; upload_url?: string };

type CreateFileResponse = {
  file_id: string;
  upload_id?: string;
  part_info_list?: PartInfo[];
};

function partCount(size: number) {
  return Math.max(1, Math.ceil(size / PDS_PART_BYTES));
}

function partUrlsFrom(list: PartInfo[] | undefined): Record<number, string> {
  const urls: Record<number, string> = {};
  for (const part of list ?? [])
    if (part.upload_url) urls[part.part_number] = part.upload_url;
  return urls;
}

type ClaimResult =
  | { kind: "reserved"; entry: null }
  | { kind: "existing"; entry: UploadLedgerEntry }
  | { kind: "unavailable"; entry: null };

async function claimOrWaitForEntry({
  key,
  token,
  sleepFn,
  budget,
}: {
  key: string;
  token: string;
  sleepFn: (ms: number) => Promise<void>;
  budget: { waits: number };
}): Promise<ClaimResult> {
  for (;;) {
    let reserved: boolean;
    try {
      reserved = await reserveUploadSlot(key, token);
    } catch {
      // While Redis is unreachable, server saves proceed without a ledger.
      return { kind: "unavailable", entry: null };
    }
    if (reserved) return { kind: "reserved", entry: null };

    let found: Awaited<ReturnType<typeof getUploadLedgerEntry>>;
    try {
      found = await getUploadLedgerEntry(key);
    } catch {
      return { kind: "unavailable", entry: null };
    }
    if (found && found.status !== "creating")
      return { kind: "existing", entry: found };
    if (!found) continue;
    await waitForClaim(budget, sleepFn);
  }
}

async function waitForClaim(
  budget: { waits: number },
  sleepFn: (ms: number) => Promise<void>,
) {
  if (budget.waits >= 10)
    throw new Error(
      "This file is still being saved by another request. Try again shortly.",
    );
  budget.waits++;
  await sleepFn(500);
}

/**
 * The file at this id, unless it is not there (not found, or in the recycle
 * bin), still mid-upload (PDS leaves a created file "uploading" until
 * complete ends it; a missing status means it already finished), or not yet
 * the full `expectedSize`. Other errors are passed on.
 */
export async function findExistingFile({
  config,
  driveId,
  fileId,
  expectedSize,
  fetchFn,
  logger,
  sleepFn,
}: {
  config: PdsConfig;
  driveId: string;
  fileId: string;
  expectedSize: number;
  fetchFn: FetchLike;
  logger?: Logger;
  sleepFn?: (ms: number) => Promise<void>;
}): Promise<{ fileId: string; name?: string; size?: number } | null> {
  try {
    const found = await pdsCall<{
      file_id?: string;
      name?: string;
      size?: number;
      trashed?: boolean;
      status?: string;
    }>(
      config,
      "/v2/file/get",
      { drive_id: driveId, file_id: fileId },
      fetchFn,
      {
        logger,
        sleepFn,
      },
    );
    if (!found.file_id) return null;
    if (
      found.trashed ||
      found.status === "trashed" ||
      found.status === "recycled" ||
      found.status === "uploading"
    )
      return null;
    if (found.size !== expectedSize) return null;
    return { fileId: found.file_id, name: found.name, size: found.size };
  } catch (err) {
    if (isNotFound(err)) return null;
    throw err;
  }
}

function isNotFound(err: unknown): boolean {
  return err instanceof Error && (err as { status?: number }).status === 404;
}

/** A fresh signed PUT url for one part, when the one from create has expired or run out. */
export async function renewPartUploadUrl({
  config,
  driveId,
  fileId,
  uploadId,
  partNumber,
  fetchFn,
  logger,
}: {
  config: PdsConfig;
  driveId: string;
  fileId: string;
  uploadId: string;
  partNumber: number;
  fetchFn: FetchLike;
  logger?: Logger;
}): Promise<string> {
  const result = await pdsCall<{ part_info_list?: PartInfo[] }>(
    config,
    "/v2/file/get_upload_url",
    {
      drive_id: driveId,
      file_id: fileId,
      upload_id: uploadId,
      part_info_list: [{ part_number: partNumber }],
    },
    fetchFn,
    { logger },
  );
  const url = result.part_info_list?.[0]?.upload_url;
  if (!url)
    throw new Error("Raven Drive did not return a fresh upload address.");
  return url;
}

/** PUTs one part, waiting on 429/5xx the same way as `pdsCall`. Returns the final response either way. */
export async function putPart({
  url,
  chunk,
  fetchFn,
  sleepFn,
  logger,
  partNumber,
}: {
  url: string;
  chunk: Uint8Array;
  fetchFn: FetchLike;
  sleepFn: (ms: number) => Promise<void>;
  logger?: Logger;
  partNumber: number;
}): Promise<Response> {
  for (let attempt = 0; ; attempt++) {
    const response = await fetchFn(url, {
      method: "PUT",
      body: chunk as BodyInit,
      redirect: "error",
      signal: AbortSignal.timeout(10 * 60_000),
    });
    if (response.ok || attempt >= MAX_RETRIES) return response;
    if (!RETRYABLE_STATUS.has(response.status)) return response;
    const wait =
      retryAfterMs(response.headers.get("retry-after")) ??
      RETRY_BACKOFF_MS[attempt] ??
      RETRY_BACKOFF_MS.at(-1)!;
    logger?.warn("Raven Drive part upload slowed down", {
      partNumber,
      status: response.status,
      attempt: attempt + 1,
    });
    await sleepFn(wait);
  }
}

/** A 403 whose body names expiry, specifically — not any 4xx — gets a fresh upload address instead of failing. */
function isExpiredPartUrl(status: number, bodyText: string): boolean {
  return status === 403 && /expir/i.test(bodyText);
}

function concatChunks(chunks: Uint8Array[], length: number): Uint8Array {
  if (chunks.length === 1) return chunks[0];
  const combined = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.length;
  }
  return combined;
}

/** Splits a Buffer or a PdsUploadSource into part-sized chunks, reading a stream source once, part by part. */
function partsFrom(
  content: Buffer | PdsUploadSource,
  size: number,
): AsyncIterable<Uint8Array> {
  if (Buffer.isBuffer(content)) {
    return (async function* bufferParts() {
      const total = partCount(size);
      for (let i = 0; i < total; i++) {
        const start = i * PDS_PART_BYTES;
        yield content.subarray(start, Math.min(start + PDS_PART_BYTES, size));
      }
    })();
  }
  const source = content;
  return (async function* streamParts() {
    let pending: Uint8Array[] = [];
    let pendingLength = 0;
    for (;;) {
      const chunk = await source.read();
      if (chunk === null) break;
      pending.push(chunk);
      pendingLength += chunk.length;
      while (pendingLength >= PDS_PART_BYTES) {
        const combined = concatChunks(pending, pendingLength);
        yield combined.subarray(0, PDS_PART_BYTES);
        const rest = combined.subarray(PDS_PART_BYTES);
        pending = rest.length ? [rest] : [];
        pendingLength = rest.length;
      }
    }
    if (pendingLength > 0) yield concatChunks(pending, pendingLength);
  })();
}

async function uploadRemainingParts({
  config,
  driveId,
  parts,
  size,
  entry,
  key,
  token,
  partUrls,
  initialSaveNeeded,
  staleUploadId,
  fetchFn,
  logger,
  sleepFn,
}: {
  config: PdsConfig;
  driveId: string;
  parts: AsyncIterable<Uint8Array>;
  size: number;
  entry: UploadLedgerEntry;
  key: string;
  token: string;
  partUrls: Record<number, string>;
  initialSaveNeeded: boolean;
  staleUploadId?: string;
  fetchFn: FetchLike;
  logger?: Logger;
  sleepFn: (ms: number) => Promise<void>;
}) {
  const total = partCount(size);
  const done = new Set(entry.completedParts);
  if (initialSaveNeeded) {
    const saved = await saveUploadLedgerEntry(
      key,
      entry,
      token,
      staleUploadId,
    ).catch(() => undefined);
    if (saved === false) throw new UploadRecordLost(null);
  }
  let partNumber = 0;
  let uploadedBytes = 0;
  for await (const chunk of parts) {
    partNumber++;
    uploadedBytes += chunk.length;
    if (uploadedBytes > size) {
      await deleteOwnedUploadLedgerEntry(key, {
        uploadId: entry.uploadId,
      }).catch(() => undefined);
      throw new Error(
        `The file source delivered more than the declared ${size} bytes.`,
      );
    }

    if (done.has(partNumber)) continue;

    let uploadUrl =
      partUrls[partNumber] ??
      (await renewPartUploadUrl({
        config,
        driveId,
        fileId: entry.fileId,
        uploadId: entry.uploadId,
        partNumber,
        fetchFn,
        logger,
      }));

    let put = await putPart({
      url: uploadUrl,
      chunk,
      fetchFn,
      sleepFn,
      logger,
      partNumber,
    });
    if (!put.ok) {
      const bodyText = await put.text().catch(() => "");
      if (isExpiredPartUrl(put.status, bodyText)) {
        uploadUrl = await renewPartUploadUrl({
          config,
          driveId,
          fileId: entry.fileId,
          uploadId: entry.uploadId,
          partNumber,
          fetchFn,
          logger,
        });
        partUrls[partNumber] = uploadUrl;
        put = await putPart({
          url: uploadUrl,
          chunk,
          fetchFn,
          sleepFn,
          logger,
          partNumber,
        });
      }
    }
    if (!put.ok)
      throw new Error(`Raven Drive refused the file upload (${put.status}).`);

    done.add(partNumber);
    entry.completedParts = [...done];
    const updated = await addCompletedUploadPart(
      key,
      partNumber,
      entry.uploadId,
    ).catch(() => null);
    if (!updated) {
      const current = await getUploadLedgerEntry(key).catch(() => undefined);
      if (current && recordIsForeign(current, entry, token, staleUploadId))
        throw new UploadRecordLost(current);
      // An empty key is not lost: the own upload may be saved again.
      const saved = await saveUploadLedgerEntry(
        key,
        entry,
        token,
        staleUploadId,
      ).catch(() => undefined);
      if (saved === false) throw new UploadRecordLost(current ?? null);
    }
  }
  if (partNumber !== total || uploadedBytes !== size) {
    await deleteOwnedUploadLedgerEntry(key, { uploadId: entry.uploadId }).catch(
      () => undefined,
    );
    throw new Error(
      `The file source delivered ${uploadedBytes} of the declared ${size} bytes, in ${partNumber} of ${total} parts.`,
    );
  }
}

function recordIsForeign(
  current: NonNullable<Awaited<ReturnType<typeof getUploadLedgerEntry>>>,
  entry: UploadLedgerEntry,
  token: string,
  staleUploadId?: string,
) {
  if (current.status === "creating") return current.token !== token;
  return (
    current.uploadId !== entry.uploadId &&
    (current.status !== "uploaded" || current.uploadId !== staleUploadId)
  );
}

class UploadRecordLost extends Error {
  readonly entry: Awaited<ReturnType<typeof getUploadLedgerEntry>>;

  constructor(entry: Awaited<ReturnType<typeof getUploadLedgerEntry>>) {
    super("Upload record ownership was lost");
    this.entry = entry;
  }
}

async function recoverLostUpload({
  config,
  driveId,
  entry,
  name,
  size,
  fetchFn,
  logger,
  sleepFn,
}: {
  config: PdsConfig;
  driveId: string;
  entry: Awaited<ReturnType<typeof getUploadLedgerEntry>>;
  name: string;
  size: number;
  fetchFn: FetchLike;
  logger?: Logger;
  sleepFn: (ms: number) => Promise<void>;
}) {
  if (entry?.status === "uploaded") {
    const existing = await findExistingFile({
      config,
      driveId,
      fileId: entry.fileId,
      expectedSize: entry.size,
      fetchFn,
      logger,
      sleepFn,
    });
    if (existing)
      return {
        driveId,
        fileId: entry.fileId,
        name: existing.name ?? name,
        size: existing.size ?? size,
      };
  }
  throw new Error(
    "This file is still being saved by another request. Try again shortly.",
  );
}

async function findUserByAddress({
  adminConfig,
  driveEmail,
  canMatchByAddress,
  fetchFn,
}: {
  adminConfig: PdsConfig;
  driveEmail: string;
  canMatchByAddress: (pdsUserId: string) => Promise<boolean>;
  fetchFn: FetchLike;
}) {
  const notFound = new Error(
    `No Raven Drive account was found for ${driveEmail}. Ask an admin to add this person to Raven Drive.`,
  );
  const found = await pdsCall<{
    items?: { user_id: string; email?: string; nick_name?: string }[];
  }>(adminConfig, "/v2/user/search", { email: driveEmail, limit: 10 }, fetchFn);
  const user = (found.items ?? []).find(
    (item) => item.email?.trim().toLowerCase() === driveEmail,
  );
  if (!user?.user_id) throw notFound;
  if (!(await canMatchByAddress(user.user_id))) throw notFound;
  return user;
}

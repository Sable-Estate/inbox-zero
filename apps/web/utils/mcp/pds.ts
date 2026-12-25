import { createHash, createHmac } from "node:crypto";
import {
  contentHashOf,
  getUploadLedgerEntry,
  saveUploadLedgerEntry,
  uploadLedgerKey,
  type UploadLedgerEntry,
} from "@/utils/mcp/upload-ledger";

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
export const PDS_PART_BYTES = 8 * 1024 * 1024;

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
    shareBaseUrl:
      env.PDS_SHARE_BASE_URL?.trim() || "https://drive.gfmwy.com/s/",
  };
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

function defaultSleep(ms: number) {
  return new Promise<void>((resolve) => setTimeout(resolve, ms));
}

/** Retry-After as seconds or an HTTP date; null when absent or unparsable. */
function retryAfterMs(header: string | null): number | null {
  if (!header) return null;
  const seconds = Number(header);
  if (Number.isFinite(seconds)) return Math.max(0, seconds * 1000);
  const at = Date.parse(header);
  return Number.isFinite(at) ? Math.max(0, at - Date.now()) : null;
}

/** A refused call whose body names a specific, recognizable reason (e.g. a name clash on move). */
export class PdsKnownRefusal extends Error {
  code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = "PdsKnownRefusal";
    this.code = code;
  }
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

/**
 * Posts one PDS call. On 429 or 5xx it waits as `Retry-After` says, or
 * 1/2/4 seconds, and tries again up to 3 times. Pass `retryable: false` for a
 * call whose side effect must never run twice without an explicit check first
 * (file create, file complete) — those throw on the first refusal instead.
 */
export async function pdsCall<T>(
  config: PdsConfig,
  path: string,
  body: Record<string, unknown>,
  fetchFn: FetchLike,
  {
    retryable = true,
    sleepFn = defaultSleep,
  }: { retryable?: boolean; sleepFn?: (ms: number) => Promise<void> } = {},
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
      );
    const canRetry =
      retryable &&
      RETRYABLE_STATUS.has(response.status) &&
      attempt < MAX_RETRIES;
    if (!canRetry)
      throw new Error(
        `Raven Drive refused the request (${response.status} on ${path}): ${text}`,
      );
    const wait =
      retryAfterMs(response.headers.get("retry-after")) ??
      RETRY_BACKOFF_MS[attempt] ??
      RETRY_BACKOFF_MS.at(-1)!;
    await sleepFn(wait);
  }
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

/** A fresh signed PUT url for one part, when the one from create has expired or run out. */
async function renewPartUploadUrl({
  config,
  driveId,
  fileId,
  uploadId,
  partNumber,
  fetchFn,
}: {
  config: PdsConfig;
  driveId: string;
  fileId: string;
  uploadId: string;
  partNumber: number;
  fetchFn: FetchLike;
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
  );
  const url = result.part_info_list?.[0]?.upload_url;
  if (!url)
    throw new Error("Raven Drive did not return a fresh upload address.");
  return url;
}

/** Whether a file id still resolves to something on the drive (outcome 2's "as long as it still is there"). */
async function driveFileStillExists({
  config,
  driveId,
  fileId,
  fetchFn,
}: {
  config: PdsConfig;
  driveId: string;
  fileId: string;
  fetchFn: FetchLike;
}): Promise<boolean> {
  try {
    const found = await pdsCall<{ file_id?: string }>(
      config,
      "/v2/file/get",
      { drive_id: driveId, file_id: fileId },
      fetchFn,
    );
    return !!found.file_id;
  } catch {
    // Unknown either way; safer to re-upload than to hand back a dangling id.
    return false;
  }
}

async function uploadRemainingParts({
  config,
  driveId,
  content,
  entry,
  key,
  fetchFn,
}: {
  config: PdsConfig;
  driveId: string;
  content: Buffer;
  entry: UploadLedgerEntry;
  key: string;
  fetchFn: FetchLike;
}) {
  const total = partCount(content.length);
  const done = new Set(entry.completedParts);
  for (let partNumber = 1; partNumber <= total; partNumber++) {
    if (done.has(partNumber)) continue;
    const start = (partNumber - 1) * PDS_PART_BYTES;
    const end = Math.min(start + PDS_PART_BYTES, content.length);
    const chunk = content.subarray(start, end);

    let uploadUrl = entry.partUrls[partNumber];
    if (!uploadUrl) {
      uploadUrl = await renewPartUploadUrl({
        config,
        driveId,
        fileId: entry.fileId,
        uploadId: entry.uploadId,
        partNumber,
        fetchFn,
      });
      entry.partUrls[partNumber] = uploadUrl;
    }

    let put = await fetchFn(uploadUrl, {
      method: "PUT",
      body: new Uint8Array(chunk),
      redirect: "error",
      signal: AbortSignal.timeout(10 * 60_000),
    });
    // A signed PUT url that has run out is refused (not a transient 429/5xx);
    // get a new one for this part only and try once more.
    if (!put.ok && put.status !== 429 && put.status < 500) {
      uploadUrl = await renewPartUploadUrl({
        config,
        driveId,
        fileId: entry.fileId,
        uploadId: entry.uploadId,
        partNumber,
        fetchFn,
      });
      entry.partUrls[partNumber] = uploadUrl;
      put = await fetchFn(uploadUrl, {
        method: "PUT",
        body: new Uint8Array(chunk),
        redirect: "error",
        signal: AbortSignal.timeout(10 * 60_000),
      });
    }
    if (!put.ok)
      throw new Error(`Raven Drive refused the file upload (${put.status}).`);

    done.add(partNumber);
    entry.completedParts = [...done];
    await saveUploadLedgerEntry(key, entry);
  }
}

/**
 * Uploads a file in 8 MB parts, resuming from wherever an earlier attempt on
 * the same person + drive + folder + name + content left off (tracked in the
 * upload ledger for 24 hours). A repeat of the same save, within that window
 * and while the earlier file is still there, returns that file instead of
 * uploading again; a different file sharing the same name still gets its own
 * drive-assigned name via check_name_mode: auto_rename.
 */
export async function uploadToPds({
  config,
  name,
  content,
  mimeType,
  parentFileId,
  personKey,
  fetchFn = fetch,
}: {
  config: PdsConfig;
  name: string;
  content: Buffer;
  mimeType: string;
  parentFileId?: string;
  /** Who is saving this file — scopes the ledger and outcome 2's dedup. */
  personKey: string;
  fetchFn?: FetchLike;
}) {
  if (content.length > PDS_MAX_FILE_BYTES)
    throw new Error(
      `Files must be ${PDS_MAX_FILE_BYTES / (1024 * 1024)} MB or smaller.`,
    );

  const driveId = await resolvePdsDriveId(config, fetchFn);
  const folderId = parentFileId || config.parentFileId;
  const contentHash = contentHashOf(content);
  const key = uploadLedgerKey({
    personKey,
    driveId,
    parentFileId: folderId,
    name,
    contentHash,
  });

  let entry = await getUploadLedgerEntry(key);
  if (entry?.status === "uploaded") {
    if (
      await driveFileStillExists({
        config,
        driveId,
        fileId: entry.fileId,
        fetchFn,
      })
    )
      return { driveId, fileId: entry.fileId, name, size: entry.size };
    entry = null;
  }

  if (!entry) {
    const created = await pdsCall<CreateFileResponse>(
      config,
      "/v2/file/create",
      {
        drive_id: driveId,
        parent_file_id: folderId,
        name,
        type: "file",
        size: content.length,
        content_type: mimeType,
        check_name_mode: "auto_rename",
        part_info_list: Array.from(
          { length: partCount(content.length) },
          (_, i) => ({
            part_number: i + 1,
          }),
        ),
      },
      fetchFn,
      { retryable: false },
    );
    if (!created.file_id || !created.upload_id)
      throw new Error("Raven Drive did not return an upload address.");
    entry = {
      fileId: created.file_id,
      uploadId: created.upload_id,
      size: content.length,
      completedParts: [],
      partUrls: partUrlsFrom(created.part_info_list),
      status: "uploading",
    };
    await saveUploadLedgerEntry(key, entry);
  }

  await uploadRemainingParts({ config, driveId, content, entry, key, fetchFn });

  const completed = await pdsCall<{ name?: string; size?: number }>(
    config,
    "/v2/file/complete",
    {
      drive_id: driveId,
      file_id: entry.fileId,
      upload_id: entry.uploadId,
    },
    fetchFn,
    { retryable: false },
  );

  const result = {
    driveId,
    fileId: entry.fileId,
    name: completed.name ?? name,
    size: completed.size ?? content.length,
  };
  await saveUploadLedgerEntry(key, { ...entry, status: "uploaded" });
  return result;
}

export async function createPdsShareLink({
  config,
  fileId,
  driveId,
  expiresInDays,
  password,
  fetchFn = fetch,
  now = new Date(),
}: {
  config: PdsConfig;
  fileId: string;
  driveId?: string;
  expiresInDays: number;
  password?: string;
  fetchFn?: FetchLike;
  now?: Date;
}) {
  const resolvedDriveId = driveId ?? (await resolvePdsDriveId(config, fetchFn));
  const expiresAt = new Date(now.getTime() + expiresInDays * 86_400_000);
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

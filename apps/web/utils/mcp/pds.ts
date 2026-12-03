import { createHash, createHmac } from "node:crypto";

/**
 * Alibaba Cloud Drive and Photo Service (PDS) client: upload a file with an
 * AccessKey pair and make a share link. Settings come from environment
 * variables so the key never sits in code:
 *
 *   PDS_DOMAIN_ID plus ONE way to sign in:
 *     - PDS_API_KEY (the drive's own user key; sent as a Bearer token; it
 *       acts as that user, so PDS_USER_ID is not needed), or
 *     - PDS_ACCESS_KEY_ID + PDS_ACCESS_KEY_SECRET + PDS_USER_ID (Alibaba Cloud
 *       AccessKey pair; PDS_USER_ID is the drive user that owns the links)
 *   PDS_DRIVE_ID (optional with an API key: the personal drive is found
 *   automatically; required with an AccessKey pair)
 *   PDS_PARENT_FILE_ID (optional folder id, default "root")
 *   PDS_ENDPOINT (optional, default https://<domain>.api.aliyunpds.com)
 *   PDS_SHARE_BASE_URL (optional, default https://drive.gfmwy.com/s/)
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
  const hasAccessKey = Boolean(
    accessKeyId && accessKeySecret && driveId && userId,
  );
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
  const result = await pdsCall<{
    items?: { drive_id: string; drive_type?: string; owner_type?: string }[];
  }>(config, "/v2/drive/list_my_drives", {}, fetchFn);
  const items = result.items ?? [];
  const personal =
    items.find((d) => d.drive_type === "normal" || d.owner_type === "user") ??
    items[0];
  if (!personal?.drive_id)
    throw new Error("The drive did not list a personal drive for this key.");
  return personal.drive_id;
}

async function pdsCall<T>(
  config: PdsConfig,
  path: string,
  body: Record<string, unknown>,
  fetchFn: FetchLike,
): Promise<T> {
  const payload = JSON.stringify({ domain_id: config.domainId, ...body });
  const bodyMd5 = createHash("md5").update(payload, "utf8").digest("base64");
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
  if (!response.ok) {
    // The response can echo the string to sign; keep only a short summary.
    const text = (await response.text().catch(() => "")).slice(0, 200);
    throw new Error(
      `The drive refused the request (${response.status} on ${path}): ${text}`,
    );
  }
  return (await response.json()) as T;
}

type CreateFileResponse = {
  file_id: string;
  upload_id?: string;
  rapid_upload?: boolean;
  part_info_list?: { part_number: number; upload_url: string }[];
};

export async function uploadToPds({
  config,
  name,
  content,
  mimeType,
  parentFileId,
  fetchFn = fetch,
}: {
  config: PdsConfig;
  name: string;
  content: Buffer;
  mimeType: string;
  parentFileId?: string;
  fetchFn?: FetchLike;
}) {
  if (content.length > PDS_MAX_FILE_BYTES)
    throw new Error(
      `Files must be ${PDS_MAX_FILE_BYTES / (1024 * 1024)} MB or smaller.`,
    );

  const driveId = await resolvePdsDriveId(config, fetchFn);
  const created = await pdsCall<CreateFileResponse>(
    config,
    "/v2/file/create",
    {
      drive_id: driveId,
      parent_file_id: parentFileId || config.parentFileId,
      name,
      type: "file",
      size: content.length,
      content_type: mimeType,
      check_name_mode: "auto_rename",
      part_info_list: [{ part_number: 1 }],
    },
    fetchFn,
  );

  const uploadUrl = created.part_info_list?.[0]?.upload_url;
  if (!created.file_id || !created.upload_id || !uploadUrl)
    throw new Error("The drive did not return an upload address.");

  const put = await fetchFn(uploadUrl, {
    method: "PUT",
    body: new Uint8Array(content),
    redirect: "error",
    signal: AbortSignal.timeout(10 * 60_000),
  });
  if (!put.ok)
    throw new Error(`The drive refused the file upload (${put.status}).`);

  const completed = await pdsCall<{ name?: string; size?: number }>(
    config,
    "/v2/file/complete",
    {
      drive_id: driveId,
      file_id: created.file_id,
      upload_id: created.upload_id,
    },
    fetchFn,
  );

  return {
    driveId,
    fileId: created.file_id,
    name: completed.name ?? name,
    size: completed.size ?? content.length,
  };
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
    throw new Error("The drive did not return a share link.");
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

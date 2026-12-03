import { createHash, createHmac } from "node:crypto";

/**
 * Alibaba Cloud Drive and Photo Service (PDS) client: upload a file with an
 * AccessKey pair and make a share link. Settings come from environment
 * variables so the key never sits in code:
 *
 *   PDS_DOMAIN_ID, PDS_ACCESS_KEY_ID, PDS_ACCESS_KEY_SECRET, PDS_DRIVE_ID,
 *   PDS_USER_ID  (the drive user that owns the share links)
 *   PDS_PARENT_FILE_ID (optional folder id, default "root")
 *   PDS_ENDPOINT (optional, default https://<domain>.api.aliyunpds.com)
 *   PDS_SHARE_BASE_URL (optional, default https://drive.gfmwy.com/s/)
 */
export type PdsConfig = {
  domainId: string;
  accessKeyId: string;
  accessKeySecret: string;
  driveId: string;
  userId: string;
  parentFileId: string;
  endpoint: string;
  shareBaseUrl: string;
};

export const PDS_MAX_FILE_BYTES = 100 * 1024 * 1024;

export function getPdsConfig(
  env: Record<string, string | undefined> = process.env,
): PdsConfig | null {
  const domainId = env.PDS_DOMAIN_ID?.trim();
  const accessKeyId = env.PDS_ACCESS_KEY_ID?.trim();
  const accessKeySecret = env.PDS_ACCESS_KEY_SECRET?.trim();
  const driveId = env.PDS_DRIVE_ID?.trim();
  const userId = env.PDS_USER_ID?.trim();
  if (!domainId || !accessKeyId || !accessKeySecret || !driveId || !userId)
    return null;
  const endpoint = (
    env.PDS_ENDPOINT?.trim() || `https://${domainId}.api.aliyunpds.com`
  ).replace(/\/+$/, "");
  if (!endpoint.startsWith("https://"))
    throw new Error("PDS_ENDPOINT must use https.");
  return {
    domainId,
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
  config: Pick<PdsConfig, "accessKeyId" | "accessKeySecret">;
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
      Authorization: signPdsRequest({ config, path, bodyMd5, date }),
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

  const created = await pdsCall<CreateFileResponse>(
    config,
    "/v2/file/create",
    {
      drive_id: config.driveId,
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
      drive_id: config.driveId,
      file_id: created.file_id,
      upload_id: created.upload_id,
    },
    fetchFn,
  );

  return {
    fileId: created.file_id,
    name: completed.name ?? name,
    size: completed.size ?? content.length,
  };
}

export async function createPdsShareLink({
  config,
  fileId,
  expiresInDays,
  password,
  fetchFn = fetch,
  now = new Date(),
}: {
  config: PdsConfig;
  fileId: string;
  expiresInDays: number;
  password?: string;
  fetchFn?: FetchLike;
  now?: Date;
}) {
  const expiresAt = new Date(now.getTime() + expiresInDays * 86_400_000);
  const share = await pdsCall<{ share_id: string; share_pwd?: string }>(
    config,
    "/v2/share_link/create",
    {
      drive_id: config.driveId,
      user_id: config.userId,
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

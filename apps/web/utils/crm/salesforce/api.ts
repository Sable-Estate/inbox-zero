import { env } from "@/env";
import { clearCrmCache } from "@/utils/crm/cache";
import { SALESFORCE_API_VERSION } from "@/utils/crm/salesforce/api-version";
import { LOGIN_HOSTS, parseInstanceUrl } from "@/utils/crm/salesforce/host";
import {
  CrmBusyError,
  CrmNotLinkedError,
  CrmReconnectError,
  CrmSlowError,
} from "@/utils/crm/types";
import { decryptToken, encryptToken } from "@/utils/encryption";
import { createScopedLogger } from "@/utils/logger";
import prisma from "@/utils/prisma";

const logger = createScopedLogger("salesforce");

const REQUEST_TIMEOUT_MS = 8000;
const EXPIRY_MARGIN_MS = 60_000;
const ASSUMED_TOKEN_LIFE_MS = 30 * 60_000;
const NO_BODY_STATUSES = new Set([204, 205, 304]);
const DEFAULT_PAUSE_SECONDS = 300;
const MAX_PAUSE_SECONDS = 900;

// Both maps are per person.
const pausedUntil = new Map<string, number>();
const renewals = new Map<string, Promise<void>>();

export class SalesforceHttpError extends Error {
  status: number;
  code: string | null;
  constructor(status: number, code: string | null) {
    super(`Salesforce answered ${status}`);
    this.status = status;
    this.code = code;
  }
}

export function isSalesforceConfigured() {
  return Boolean(env.SALESFORCE_CLIENT_ID && env.SALESFORCE_CLIENT_SECRET);
}

export function resetSalesforceSessions() {
  pausedUntil.clear();
  renewals.clear();
}

export async function salesforceGet({
  userId,
  path,
  params,
  signal,
}: {
  userId: string;
  path: string;
  params?: Record<string, string>;
  // Work that outlives the page's limit is aborted through this.
  signal?: AbortSignal;
}): Promise<unknown> {
  if (signal?.aborted) throw new CrmSlowError();
  assertNotPaused(userId);
  const link = await readLink(userId);
  let token = link.accessToken;

  for (let attempt = 0; attempt < 2; attempt++) {
    const url = new URL(
      `/services/data/${SALESFORCE_API_VERSION}${path}`,
      link.instanceUrl,
    );
    for (const [key, value] of Object.entries(params ?? {})) {
      url.searchParams.set(key, value);
    }
    const response = await timedFetch(url, {
      headers: { authorization: `Bearer ${token}`, accept: "application/json" },
      signal,
    });

    if (response.status === 401 && attempt === 0) {
      token = await renewedToken(userId, token);
      continue;
    }
    if (response.ok) return response.json();

    const code = await errorCode(response);
    if (response.status === 429 || code === "REQUEST_LIMIT_EXCEEDED") {
      const seconds = pauseSeconds(response.headers.get("retry-after"));
      pausedUntil.set(userId, Date.now() + seconds * 1000);
      logger.warn("Salesforce asked for a pause", { userId, seconds });
      throw new CrmBusyError(seconds);
    }
    if (response.status === 401) {
      await markReconnect(userId);
      throw new CrmReconnectError();
    }
    throw new SalesforceHttpError(response.status, code);
  }
  throw new CrmReconnectError();
}

export async function salesforceInstanceUrl(userId: string) {
  return (await readLink(userId)).instanceUrl;
}

async function readLink(userId: string) {
  const row = await prisma.salesforceConnection.findUnique({
    where: { userId },
  });
  if (!row) throw new CrmNotLinkedError();
  if (row.needsReconnect) throw new CrmReconnectError();
  const instanceUrl = parseInstanceUrl(row.instanceUrl);
  if (row.expiresAt.getTime() - EXPIRY_MARGIN_MS <= Date.now()) {
    await renewOnce(userId);
    return readLink(userId);
  }
  const accessToken = decryptOrNull(row.accessToken);
  if (!accessToken) throw new CrmReconnectError();
  return { instanceUrl, accessToken };
}

// Changes whenever the person links again or the token is renewed, so a cached
// answer can never outlive the link it was read through.
export async function salesforceLinkVersion(userId: string) {
  const row = await prisma.salesforceConnection.findUnique({
    where: { userId },
    select: { id: true, updatedAt: true, needsReconnect: true },
  });
  if (!row) throw new CrmNotLinkedError();
  if (row.needsReconnect) throw new CrmReconnectError();
  return `${row.id}:${row.updatedAt.getTime()}`;
}

function decryptOrNull(value: string) {
  try {
    return decryptToken(value);
  } catch {
    return null;
  }
}

async function renewedToken(userId: string, staleToken: string) {
  const row = await prisma.salesforceConnection.findUnique({
    where: { userId },
  });
  if (!row || row.needsReconnect) throw new CrmReconnectError();
  // Another call may have renewed it while this one was waiting.
  const current = decryptOrNull(row.accessToken);
  if (current && current !== staleToken) return current;
  await renewOnce(userId);
  return (await readLink(userId)).accessToken;
}

// Ten calls that find the token out of date share one renewal.
function renewOnce(userId: string) {
  const running = renewals.get(userId);
  if (running) return running;
  const started = renew(userId).finally(() => renewals.delete(userId));
  renewals.set(userId, started);
  return started;
}

async function renew(userId: string, retried = false): Promise<void> {
  const row = await prisma.salesforceConnection.findUnique({
    where: { userId },
  });
  if (!row) throw new CrmNotLinkedError();
  const refreshToken = decryptOrNull(row.refreshToken);
  if (!refreshToken) throw new CrmReconnectError();
  if (!env.SALESFORCE_CLIENT_ID || !env.SALESFORCE_CLIENT_SECRET) {
    throw new CrmReconnectError();
  }
  const loginHost = row.isSandbox
    ? LOGIN_HOSTS.sandbox
    : LOGIN_HOSTS.production;
  const response = await timedFetch(`${loginHost}/services/oauth2/token`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "refresh_token",
      refresh_token: refreshToken,
      client_id: env.SALESFORCE_CLIENT_ID,
      client_secret: env.SALESFORCE_CLIENT_SECRET,
    }),
  });

  if (!response.ok) {
    const error = await oauthError(response);
    // Only a refused refresh token means the person must sign in again; a
    // wrong app secret is ours to fix and must not log anyone out.
    if (error === "invalid_grant") {
      // Another server may have renewed first, which retires this refresh
      // token; the stored link then holds the new one.
      const latest = await prisma.salesforceConnection.findUnique({
        where: { userId },
      });
      if (
        !retried &&
        latest &&
        !latest.needsReconnect &&
        latest.refreshToken !== row.refreshToken
      ) {
        if (latest.expiresAt.getTime() - EXPIRY_MARGIN_MS > Date.now()) return;
        return renew(userId, true);
      }
      await markReconnect(userId, row.refreshToken);
      logger.warn("Salesforce refused the renewal", { userId });
      throw new CrmReconnectError();
    }
    throw new SalesforceHttpError(response.status, error);
  }

  const body = (await response.json()) as {
    access_token?: string;
    refresh_token?: string;
  };
  if (!body.access_token) throw new CrmReconnectError();
  // Matched on the refresh token this renewal started from, so a link made
  // meanwhile is never overwritten.
  await prisma.salesforceConnection.updateMany({
    where: { userId, refreshToken: row.refreshToken },
    data: {
      accessToken: encryptToken(body.access_token) as string,
      expiresAt: new Date(Date.now() + ASSUMED_TOKEN_LIFE_MS),
      // Another server may have marked the link lost while this renewal,
      // which Salesforce accepted, was still being written.
      needsReconnect: false,
      ...(body.refresh_token
        ? { refreshToken: encryptToken(body.refresh_token) as string }
        : {}),
    },
  });
}

async function markReconnect(userId: string, refreshToken?: string) {
  await prisma.salesforceConnection.updateMany({
    where: { userId, ...(refreshToken ? { refreshToken } : {}) },
    data: { needsReconnect: true },
  });
  clearCrmCache(userId);
}

async function oauthError(response: Response): Promise<string | null> {
  try {
    const body = (await response.json()) as { error?: string };
    return typeof body.error === "string" ? body.error : null;
  } catch {
    return null;
  }
}

export async function timedFetch(
  input: string | URL,
  init: RequestInit = {},
): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  const signal = init.signal
    ? AbortSignal.any([controller.signal, init.signal])
    : controller.signal;
  try {
    // A redirect is never followed: the request carries a token or a secret.
    const response = await fetch(input, {
      ...init,
      redirect: "manual",
      signal,
    });
    // The body is read inside the time limit too, so a stalled body cannot hang.
    const body = NO_BODY_STATUSES.has(response.status)
      ? null
      : await response.arrayBuffer();
    return new Response(body, {
      status: response.status,
      headers: response.headers,
    });
  } catch (error) {
    if (signal.aborted) throw new CrmSlowError();
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

function assertNotPaused(userId: string) {
  const until = pausedUntil.get(userId);
  if (!until) return;
  const left = Math.ceil((until - Date.now()) / 1000);
  if (left <= 0) pausedUntil.delete(userId);
  else throw new CrmBusyError(left);
}

function pauseSeconds(header: string | null) {
  const given = Number(header);
  const seconds =
    Number.isFinite(given) && given > 0 ? given : DEFAULT_PAUSE_SECONDS;
  return Math.min(Math.ceil(seconds), MAX_PAUSE_SECONDS);
}

async function errorCode(response: Response): Promise<string | null> {
  try {
    const body = (await response.json()) as { errorCode?: string }[];
    return body?.[0]?.errorCode ?? null;
  } catch {
    return null;
  }
}

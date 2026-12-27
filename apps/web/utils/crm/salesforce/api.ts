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
}: {
  userId: string;
  path: string;
  params?: Record<string, string>;
}): Promise<unknown> {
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
    if (response.status === 401) throw new CrmReconnectError();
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
  const accessToken = decryptToken(row.accessToken);
  if (!accessToken) throw new CrmReconnectError();
  return { instanceUrl, accessToken };
}

async function renewedToken(userId: string, staleToken: string) {
  const row = await prisma.salesforceConnection.findUnique({
    where: { userId },
  });
  if (!row || row.needsReconnect) throw new CrmReconnectError();
  // Another call may have renewed it while this one was waiting.
  const current = decryptToken(row.accessToken);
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

async function renew(userId: string) {
  const row = await prisma.salesforceConnection.findUnique({
    where: { userId },
  });
  if (!row) throw new CrmNotLinkedError();
  const refreshToken = decryptToken(row.refreshToken);
  if (
    !refreshToken ||
    !env.SALESFORCE_CLIENT_ID ||
    !env.SALESFORCE_CLIENT_SECRET
  ) {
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

  if (response.status === 400 || response.status === 401) {
    await prisma.salesforceConnection.update({
      where: { userId },
      data: { needsReconnect: true },
    });
    clearCrmCache(userId);
    logger.warn("Salesforce refused the renewal", { userId });
    throw new CrmReconnectError();
  }
  if (!response.ok) throw new SalesforceHttpError(response.status, null);

  const body = (await response.json()) as { access_token?: string };
  if (!body.access_token) throw new CrmReconnectError();
  await prisma.salesforceConnection.update({
    where: { userId },
    data: {
      accessToken: encryptToken(body.access_token) as string,
      expiresAt: new Date(Date.now() + ASSUMED_TOKEN_LIFE_MS),
    },
  });
}

export async function timedFetch(
  input: string | URL,
  init: RequestInit = {},
): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    return await fetch(input, { ...init, signal: controller.signal });
  } catch (error) {
    if (controller.signal.aborted) throw new CrmSlowError();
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

import { createHash, randomBytes } from "node:crypto";
import { env } from "@/env";
import { clearCrmCache } from "@/utils/crm/cache";
import { isSalesforceConfigured, timedFetch } from "@/utils/crm/salesforce/api";
import { LOGIN_HOSTS, parseInstanceUrl } from "@/utils/crm/salesforce/host";
import { decryptToken, encryptToken } from "@/utils/encryption";
import { createScopedLogger } from "@/utils/logger";
import prisma from "@/utils/prisma";

const logger = createScopedLogger("salesforce-link");

export const SALESFORCE_STATE_COOKIE = "salesforce_oauth_state";
export const SALESFORCE_PKCE_COOKIE = "salesforce_pkce_verifier";

const ASSUMED_TOKEN_LIFE_MS = 30 * 60_000;

export type SalesforceLinkStatus =
  | "not_set_up"
  | "not_linked"
  | "linked"
  | "reconnect";

export function createPkcePair() {
  const verifier = randomBytes(48).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  return { verifier, challenge };
}

export function buildAuthorizationUrl({
  isSandbox,
  redirectUri,
  state,
  challenge,
}: {
  isSandbox: boolean;
  redirectUri: string;
  state: string;
  challenge: string;
}) {
  const url = new URL(
    "/services/oauth2/authorize",
    isSandbox ? LOGIN_HOSTS.sandbox : LOGIN_HOSTS.production,
  );
  url.searchParams.set("response_type", "code");
  url.searchParams.set("client_id", env.SALESFORCE_CLIENT_ID ?? "");
  url.searchParams.set("redirect_uri", redirectUri);
  url.searchParams.set("scope", "api refresh_token");
  url.searchParams.set("state", state);
  url.searchParams.set("code_challenge", challenge);
  url.searchParams.set("code_challenge_method", "S256");
  return url.toString();
}

export async function exchangeCodeAndLink({
  userId,
  code,
  verifier,
  isSandbox,
  redirectUri,
}: {
  userId: string;
  code: string;
  verifier: string;
  isSandbox: boolean;
  redirectUri: string;
}) {
  if (!isSalesforceConfigured()) throw new Error("Salesforce is not set up");
  const response = await timedFetch(
    `${isSandbox ? LOGIN_HOSTS.sandbox : LOGIN_HOSTS.production}/services/oauth2/token`,
    {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code,
        code_verifier: verifier,
        redirect_uri: redirectUri,
        client_id: env.SALESFORCE_CLIENT_ID ?? "",
        client_secret: env.SALESFORCE_CLIENT_SECRET ?? "",
      }),
    },
  );
  if (!response.ok) {
    logger.warn("Salesforce refused the code", { status: response.status });
    throw new Error("Salesforce did not accept the sign-in");
  }
  const body = (await response.json()) as {
    access_token?: string;
    refresh_token?: string;
    instance_url?: string;
  };
  if (!body.access_token || !body.refresh_token || !body.instance_url) {
    throw new Error("Salesforce's answer was incomplete");
  }
  const instanceUrl = parseInstanceUrl(body.instance_url);

  // Signing in again replaces the old link, so the old refresh token must not
  // stay valid at Salesforce.
  const previous = await prisma.salesforceConnection.findUnique({
    where: { userId },
    select: { isSandbox: true, refreshToken: true },
  });
  if (previous) {
    const old = decryptToken(previous.refreshToken);
    if (old) await revoke(previous.isSandbox, old);
  }

  const data = {
    isSandbox,
    instanceUrl,
    accessToken: encryptToken(body.access_token) as string,
    refreshToken: encryptToken(body.refresh_token) as string,
    expiresAt: new Date(Date.now() + ASSUMED_TOKEN_LIFE_MS),
    needsReconnect: false,
  };
  await prisma.salesforceConnection.upsert({
    where: { userId },
    create: { userId, ...data },
    update: data,
  });
  clearCrmCache(userId);
}

export async function unlinkSalesforce(userId: string) {
  const row = await prisma.salesforceConnection.findUnique({
    where: { userId },
    select: { isSandbox: true, refreshToken: true },
  });
  if (row) {
    const token = decryptToken(row.refreshToken);
    if (token) await revoke(row.isSandbox, token);
  }
  await prisma.salesforceConnection.deleteMany({ where: { userId } });
  clearCrmCache(userId);
}

export async function getLinkStatus(userId: string): Promise<{
  state: Exclude<SalesforceLinkStatus, "not_set_up">;
  isSandbox: boolean;
}> {
  const row = await prisma.salesforceConnection.findUnique({
    where: { userId },
    select: { needsReconnect: true, isSandbox: true },
  });
  if (!row) return { state: "not_linked", isSandbox: false };
  return {
    state: row.needsReconnect ? "reconnect" : "linked",
    isSandbox: row.isSandbox,
  };
}

// A failed revoke must not keep the person linked.
async function revoke(isSandbox: boolean, token: string) {
  try {
    await timedFetch(
      `${isSandbox ? LOGIN_HOSTS.sandbox : LOGIN_HOSTS.production}/services/oauth2/revoke`,
      {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ token }),
      },
    );
  } catch {
    logger.warn("Salesforce revoke did not go through");
  }
}

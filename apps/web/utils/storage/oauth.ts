import { env } from "@/env";
import type { StorageProvider } from "@/generated/prisma/client";

export const DROPBOX_SCOPES = ["files.metadata.read", "account_info.read"];
// Box's read-only scope for the user's own files and folders.
export const BOX_SCOPES = ["root_readonly"];

export const STORAGE_STATE_COOKIE_NAME = "storage_state";
export const STORAGE_PKCE_COOKIE_NAME = "storage_pkce_verifier";

// Any of these in a grant means the app could read content or change files.
const FORBIDDEN_SCOPE = /content|write|sharing|root_readwrite|manage/;

export type StorageTokens = {
  accessToken: string;
  refreshToken: string;
  expiresAt: Date | null;
  scope?: string;
};

export function isStorageProviderEnabled(provider: StorageProvider) {
  return provider === "dropbox"
    ? env.STORAGE_DROPBOX_ENABLED
    : env.STORAGE_BOX_ENABLED;
}

export function getStorageRedirectUri(provider: StorageProvider) {
  return `${env.NEXT_PUBLIC_BASE_URL}/api/storage/${provider}/callback`;
}

export function buildStorageAuthUrl({
  provider,
  state,
  codeChallenge,
}: {
  provider: StorageProvider;
  state: string;
  codeChallenge?: string;
}) {
  const params = new URLSearchParams({
    response_type: "code",
    redirect_uri: getStorageRedirectUri(provider),
    state,
  });
  if (provider === "dropbox") {
    params.set("client_id", requireValue(env.DROPBOX_CLIENT_ID, "Dropbox"));
    params.set("scope", DROPBOX_SCOPES.join(" "));
    params.set("token_access_type", "offline");
    if (codeChallenge) {
      params.set("code_challenge", codeChallenge);
      params.set("code_challenge_method", "S256");
    }
    return `https://www.dropbox.com/oauth2/authorize?${params}`;
  }
  params.set("client_id", requireValue(env.BOX_CLIENT_ID, "Box"));
  params.set("scope", BOX_SCOPES.join(" "));
  return `https://account.box.com/api/oauth2/authorize?${params}`;
}

export async function exchangeStorageCode({
  provider,
  code,
  codeVerifier,
  fetchFn = fetch,
}: {
  provider: StorageProvider;
  code: string;
  codeVerifier?: string;
  fetchFn?: typeof fetch;
}): Promise<StorageTokens> {
  const tokens = await requestToken(
    provider,
    {
      grant_type: "authorization_code",
      code,
      redirect_uri: getStorageRedirectUri(provider),
      ...(codeVerifier ? { code_verifier: codeVerifier } : {}),
    },
    fetchFn,
  );
  assertReadOnlyGrant(provider, tokens.scope);
  return tokens;
}

export async function refreshStorageToken({
  provider,
  refreshToken,
  fetchFn = fetch,
}: {
  provider: StorageProvider;
  refreshToken: string;
  fetchFn?: typeof fetch;
}): Promise<StorageTokens> {
  return requestToken(
    provider,
    { grant_type: "refresh_token", refresh_token: refreshToken },
    fetchFn,
  );
}

export async function fetchStorageAccount({
  provider,
  accessToken,
  fetchFn = fetch,
}: {
  provider: StorageProvider;
  accessToken: string;
  fetchFn?: typeof fetch;
}): Promise<{ email: string; accountId: string }> {
  const headers = { Authorization: `Bearer ${accessToken}` };
  if (provider === "dropbox") {
    const response = await fetchFn(
      "https://api.dropboxapi.com/2/users/get_current_account",
      { method: "POST", headers },
    );
    if (!response.ok)
      throw new Error(`Dropbox account lookup failed (${response.status})`);
    const account = (await response.json()) as {
      email?: string;
      account_id?: string;
    };
    if (!account.email || !account.account_id)
      throw new Error("Dropbox account lookup returned no email");
    return { email: account.email, accountId: account.account_id };
  }
  const response = await fetchFn("https://api.box.com/2.0/users/me", {
    headers,
  });
  if (!response.ok)
    throw new Error(`Box account lookup failed (${response.status})`);
  const account = (await response.json()) as { login?: string; id?: string };
  if (!account.login || !account.id)
    throw new Error("Box account lookup returned no email");
  return { email: account.login, accountId: String(account.id) };
}

/** The granted scopes must stay metadata-only, whatever the app registration allows. */
function assertReadOnlyGrant(provider: StorageProvider, scope?: string) {
  if (provider !== "dropbox") return;
  const granted = (scope ?? "").split(/[\s,]+/).filter(Boolean);
  if (
    !granted.includes("files.metadata.read") ||
    granted.some((s) => FORBIDDEN_SCOPE.test(s))
  )
    throw new Error("Dropbox grant is not metadata-only");
}

async function requestToken(
  provider: StorageProvider,
  params: Record<string, string>,
  fetchFn: typeof fetch,
): Promise<StorageTokens> {
  const dropbox = provider === "dropbox";
  const clientId = requireValue(
    dropbox ? env.DROPBOX_CLIENT_ID : env.BOX_CLIENT_ID,
    provider,
  );
  const clientSecret = requireValue(
    dropbox ? env.DROPBOX_CLIENT_SECRET : env.BOX_CLIENT_SECRET,
    provider,
  );
  const response = await fetchFn(
    dropbox
      ? "https://api.dropbox.com/oauth2/token"
      : "https://api.box.com/oauth2/token",
    {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        ...params,
        client_id: clientId,
        client_secret: clientSecret,
      }),
    },
  );
  if (!response.ok) throw new TokenRequestError(response.status);
  const body = (await response.json()) as {
    access_token?: string;
    refresh_token?: string;
    expires_in?: number;
    scope?: string;
  };
  if (!body.access_token) throw new Error("Token response had no access token");
  return {
    accessToken: body.access_token,
    // Dropbox keeps its refresh token on refresh; Box rotates it.
    refreshToken: body.refresh_token ?? params.refresh_token ?? "",
    expiresAt: body.expires_in
      ? new Date(Date.now() + body.expires_in * 1000)
      : null,
    scope: body.scope,
  };
}

export class TokenRequestError extends Error {
  readonly status: number;
  constructor(status: number) {
    super(`Storage token request failed (${status})`);
    this.status = status;
  }
}

function requireValue(value: string | undefined, name: string) {
  if (!value) throw new Error(`${name} storage is not configured`);
  return value;
}

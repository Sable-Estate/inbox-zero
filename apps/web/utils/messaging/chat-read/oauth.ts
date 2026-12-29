import { z } from "zod";
import { createHash, randomUUID } from "node:crypto";
import { ChatReadProvider } from "@/generated/prisma/enums";
import type { Logger } from "@/utils/logger";
import {
  generateSignedOAuthState,
  validateSignedOAuthState,
} from "@/utils/oauth/state";
import {
  CHAT_READ_OAUTH_STATE_TYPE,
  SLACK_CHAT_READ_SCOPE_STRING,
  TEAMS_CHAT_READ_SCOPE_STRING,
  TEAMS_CHAT_READ_TENANT,
} from "./constants";
import {
  createTeamsChatReadClient,
  MICROSOFT_PERSONAL_TENANT_ID,
  type GraphMe,
} from "./teams-client";
import { upsertChatReadConnection } from "./store";

const SLACK_OAUTH_AUTHORIZE_URL = "https://slack.com/oauth/v2/authorize";
const SLACK_OAUTH_ACCESS_URL = "https://slack.com/api/oauth.v2.access";
const GRAPH_AUTHORIZE_URL = "https://login.microsoftonline.com";
const GRAPH_TOKEN_PATH = "oauth2/v2.0/token";

/**
 * Slack's v2 response for a user-scope-only install. `bot_user_id` is optional
 * here because we never send the bot `scope` parameter, so Slack issues a user
 * token and no bot token. `authed_user.token` is the one we keep.
 */
const slackUserTokenResponseSchema = z.object({
  ok: z.literal(true),
  access_token: z.string().optional(),
  bot_user_id: z.string().optional(),
  authed_user: z.object({
    id: z.string().min(1),
    token: z.string().min(1),
    scope: z.string().optional(),
  }),
  team: z.object({ id: z.string().min(1), name: z.string() }),
  scope: z.string().optional(),
});

const graphTokenResponseSchema = z.object({
  access_token: z.string().min(1),
  refresh_token: z.string().optional(),
  expires_in: z.number().optional(),
  scope: z.string().optional(),
  tenant_id: z.string().optional(),
  error: z.string().optional(),
  error_description: z.string().optional(),
});

export type ChatReadOAuthError =
  | "missing_code"
  | "invalid_state"
  | "invalid_state_format"
  | "provider_error"
  | "missing_user_token"
  | "personal_account_unsupported"
  | "not_configured";

export class ChatReadOAuthFailure extends Error {
  readonly reason: ChatReadOAuthError;
  readonly emailAccountId?: string;

  constructor(
    reason: ChatReadOAuthError,
    message: string,
    emailAccountId?: string,
  ) {
    super(message);
    this.name = "ChatReadOAuthFailure";
    this.reason = reason;
    this.emailAccountId = emailAccountId;
  }
}

const chatReadStateSchema = z.object({
  emailAccountId: z.string().min(1).max(64),
  type: z.enum([
    CHAT_READ_OAUTH_STATE_TYPE.SLACK,
    CHAT_READ_OAUTH_STATE_TYPE.TEAMS,
  ]),
  nonce: z.string().min(8).max(128),
});

export function buildSlackChatReadAuthUrl({
  emailAccountId,
  redirectUri,
  clientId,
}: {
  emailAccountId: string;
  redirectUri: string;
  clientId: string;
}): { url: string; state: string } {
  const state = generateSignedOAuthState({
    emailAccountId,
    type: CHAT_READ_OAUTH_STATE_TYPE.SLACK,
    nonce: randomUUID(),
  });

  const params = new URLSearchParams({
    client_id: clientId,
    redirect_uri: redirectUri,
    state,
    // `user_scope` only. Sending `scope` as well would ask Slack for a bot
    // token, which is the notification bot's business, not this connection's.
    user_scope: SLACK_CHAT_READ_SCOPE_STRING,
  });

  return { url: `${SLACK_OAUTH_AUTHORIZE_URL}?${params.toString()}`, state };
}

/** PKCE for the Graph flow; `S256` keeps the verifier out of the redirect. */
export function createTeamsPkcePair(): {
  codeVerifier: string;
  codeChallenge: string;
} {
  const codeVerifier =
    randomUUID().replace(/-/g, "") + randomUUID().replace(/-/g, "");
  const codeChallenge = createHash("sha256")
    .update(codeVerifier)
    .digest("base64url");
  return { codeVerifier, codeChallenge };
}

export function buildTeamsChatReadAuthUrl({
  emailAccountId,
  redirectUri,
  clientId,
  tenantId = TEAMS_CHAT_READ_TENANT,
  codeChallenge,
}: {
  emailAccountId: string;
  redirectUri: string;
  clientId: string;
  tenantId?: string;
  codeChallenge: string;
}): { url: string; state: string } {
  const state = generateSignedOAuthState({
    emailAccountId,
    type: CHAT_READ_OAUTH_STATE_TYPE.TEAMS,
    nonce: randomUUID(),
  });

  const params = new URLSearchParams({
    client_id: clientId,
    response_type: "code",
    redirect_uri: redirectUri,
    response_mode: "query",
    scope: TEAMS_CHAT_READ_SCOPE_STRING,
    state,
    code_challenge: codeChallenge,
    code_challenge_method: "S256",
    // The read consent must be explicit and separate from the existing
    // Microsoft mail sign-in, which never asks for Chat.Read.
    prompt: "consent",
  });

  return {
    url: `${GRAPH_AUTHORIZE_URL}/${encodeURIComponent(tenantId)}/oauth2/v2.0/authorize?${params.toString()}`,
    state,
  };
}

export function validateChatReadState({
  provider,
  receivedState,
  storedState,
}: {
  provider: ChatReadProvider;
  receivedState: string | null;
  storedState: string | undefined;
}): { emailAccountId: string } {
  const expectedType =
    provider === ChatReadProvider.SLACK
      ? CHAT_READ_OAUTH_STATE_TYPE.SLACK
      : CHAT_READ_OAUTH_STATE_TYPE.TEAMS;

  const validation = validateSignedOAuthState({ receivedState, storedState });
  if (!validation.success) {
    throw new ChatReadOAuthFailure(validation.error, "OAuth state mismatch");
  }

  const parsed = chatReadStateSchema.safeParse(validation.state);
  if (!parsed.success || parsed.data.type !== expectedType) {
    throw new ChatReadOAuthFailure(
      "invalid_state_format",
      "OAuth state was issued for a different flow",
    );
  }

  return { emailAccountId: parsed.data.emailAccountId };
}

export async function completeSlackChatReadOAuth({
  code,
  clientSecret,
  clientId,
  redirectUri,
  emailAccountId,
  logger,
  fetchImpl = fetch,
}: {
  code: string;
  clientId: string;
  clientSecret: string;
  redirectUri: string;
  emailAccountId: string;
  logger: Logger;
  fetchImpl?: typeof fetch;
}): Promise<{ connectionId: string; workspaceId: string }> {
  const response = await fetchImpl(SLACK_OAUTH_ACCESS_URL, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      client_id: clientId,
      client_secret: clientSecret,
      code,
      redirect_uri: redirectUri,
    }),
  });

  const raw: unknown = await response.json();
  if (
    typeof raw === "object" &&
    raw !== null &&
    "ok" in raw &&
    (raw as { ok: unknown }).ok !== true
  ) {
    const slackError = String((raw as { error?: unknown }).error ?? "unknown");
    throw new ChatReadOAuthFailure(
      "provider_error",
      `Slack OAuth error: ${slackError}`,
      emailAccountId,
    );
  }

  const parsed = slackUserTokenResponseSchema.safeParse(raw);
  if (!parsed.success) {
    throw new ChatReadOAuthFailure(
      "provider_error",
      "Invalid Slack OAuth response",
      emailAccountId,
    );
  }

  // A user token is the whole point: without one we could only read the bot's
  // own DMs, which the notification bot already does.
  const userToken = parsed.data.authed_user.token;
  if (!userToken) {
    throw new ChatReadOAuthFailure(
      "missing_user_token",
      "Slack did not return a user token",
      emailAccountId,
    );
  }

  const connection = await upsertChatReadConnection({
    emailAccountId,
    provider: ChatReadProvider.SLACK,
    workspaceId: parsed.data.team.id,
    workspaceName: parsed.data.team.name,
    providerUserId: parsed.data.authed_user.id,
    accessToken: userToken,
    // Slack user tokens do not expire and are not refreshed.
    refreshToken: null,
    expiresAt: null,
    scopes: parsed.data.authed_user.scope ?? SLACK_CHAT_READ_SCOPE_STRING,
    logger,
  });

  logger.info("Slack chat read connection created", {
    workspaceId: parsed.data.team.id,
  });

  return { connectionId: connection.id, workspaceId: parsed.data.team.id };
}

/**
 * Refuses anything that is not a work or school account. Both signals have to
 * pass: the tenant the token was issued in, and the profile Graph returns.
 */
export function assertWorkOrSchoolAccount({
  tenantId,
  me,
}: {
  tenantId: string | null | undefined;
  me: GraphMe | null;
}): void {
  if (tenantId && tenantId === MICROSOFT_PERSONAL_TENANT_ID) {
    throw new ChatReadOAuthFailure(
      "personal_account_unsupported",
      "Teams chats need a work or school account",
    );
  }
  if (!me?.id) {
    throw new ChatReadOAuthFailure(
      "personal_account_unsupported",
      "Microsoft did not return a work or school profile",
    );
  }
}

export async function completeTeamsChatReadOAuth({
  code,
  codeVerifier,
  clientId,
  clientSecret,
  redirectUri,
  tenantId,
  emailAccountId,
  logger,
  fetchImpl = fetch,
}: {
  code: string;
  codeVerifier: string;
  clientId: string;
  clientSecret: string;
  redirectUri: string;
  tenantId?: string;
  emailAccountId: string;
  logger: Logger;
  fetchImpl?: typeof fetch;
}): Promise<{ connectionId: string; workspaceId: string }> {
  const tokens = await exchangeGraphCode({
    code,
    codeVerifier,
    clientId,
    clientSecret,
    redirectUri,
    tenantId,
    emailAccountId,
    fetchImpl,
  });

  const graphTenantId = tokens.tenant_id ?? tenantId ?? TEAMS_CHAT_READ_TENANT;

  const client = createTeamsChatReadClient({
    getAccessToken: async () => tokens.access_token,
    fetchImpl,
  });

  let me: GraphMe | null = null;
  try {
    me = await client.getMe();
  } catch (error) {
    logger.warn("Teams chat read profile lookup failed", {
      error: error instanceof Error ? error.message : String(error),
    });
  }

  assertWorkOrSchoolAccount({ tenantId: graphTenantId, me });

  const connection = await upsertChatReadConnection({
    emailAccountId,
    provider: ChatReadProvider.TEAMS,
    workspaceId: graphTenantId,
    workspaceName: me?.userPrincipalName?.split("@")[1] ?? null,
    providerUserId: me?.id ?? null,
    accessToken: tokens.access_token,
    refreshToken: tokens.refresh_token ?? null,
    expiresAt: expiresAtFrom(tokens.expires_in),
    scopes: tokens.scope ?? TEAMS_CHAT_READ_SCOPE_STRING,
    logger,
  });

  logger.info("Teams chat read connection created", {
    tenantId: graphTenantId,
  });

  return { connectionId: connection.id, workspaceId: graphTenantId };
}

export async function refreshTeamsChatReadToken(input: {
  refreshToken: string;
  clientId: string;
  clientSecret: string;
  redirectUri: string;
  tenantId?: string;
  fetchImpl?: typeof fetch;
}): Promise<{
  accessToken: string;
  refreshToken: string | null;
  expiresAt: Date | null;
  tenantId: string | null;
}> {
  const tokens = await exchangeGraphCode({
    grantType: "refresh_token",
    refresh_token: input.refreshToken,
    clientId: input.clientId,
    clientSecret: input.clientSecret,
    redirectUri: input.redirectUri,
    tenantId: input.tenantId,
    emailAccountId: null,
    fetchImpl: input.fetchImpl,
  });

  return {
    accessToken: tokens.access_token,
    refreshToken: tokens.refresh_token ?? null,
    expiresAt: expiresAtFrom(tokens.expires_in),
    tenantId: tokens.tenant_id ?? null,
  };
}

async function exchangeGraphCode(input: {
  code?: string;
  codeVerifier?: string;
  grantType?: "authorization_code" | "refresh_token";
  refresh_token?: string;
  clientId: string;
  clientSecret: string;
  redirectUri: string;
  tenantId?: string;
  emailAccountId: string | null;
  fetchImpl?: typeof fetch;
}): Promise<z.infer<typeof graphTokenResponseSchema>> {
  const tenant = input.tenantId ?? TEAMS_CHAT_READ_TENANT;
  const grantType =
    input.grantType ??
    (input.refresh_token ? "refresh_token" : "authorization_code");

  const body = new URLSearchParams({
    client_id: input.clientId,
    client_secret: input.clientSecret,
    grant_type: grantType,
    redirect_uri: input.redirectUri,
    scope: TEAMS_CHAT_READ_SCOPE_STRING,
  });
  if (input.code) body.set("code", input.code);
  if (input.codeVerifier) body.set("code_verifier", input.codeVerifier);
  if (input.refresh_token) body.set("refresh_token", input.refresh_token);

  const response = await (input.fetchImpl ?? fetch)(
    `${GRAPH_AUTHORIZE_URL}/${encodeURIComponent(tenant)}/${GRAPH_TOKEN_PATH}`,
    {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body,
    },
  );

  const raw = graphTokenResponseSchema.safeParse(await response.json());
  if (!raw.success || raw.data.error || !raw.data.access_token) {
    throw new ChatReadOAuthFailure(
      "provider_error",
      `Microsoft token error: ${raw.success ? (raw.data.error ?? "invalid_response") : "invalid_response"}`,
      input.emailAccountId ?? undefined,
    );
  }

  return raw.data;
}

function expiresAtFrom(expiresIn: number | undefined): Date | null {
  if (typeof expiresIn !== "number" || !Number.isFinite(expiresIn)) return null;
  return new Date(Date.now() + expiresIn * 1000);
}

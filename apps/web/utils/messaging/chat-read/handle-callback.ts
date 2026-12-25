import { type NextRequest, NextResponse, after } from "next/server";
import { env } from "@/env";
import { ChatReadProvider } from "@/generated/prisma/enums";
import type { Logger } from "@/utils/logger";
import prisma from "@/utils/prisma";
import { parseSignedOAuthState } from "@/utils/oauth/state";
import {
  chatReadSettingsUrl,
  chatReadSlackRedirectUri,
  chatReadTeamsNotificationUrl,
  chatReadTeamsRedirectUri,
  getSlackChatReadConfig,
  getTeamsChatReadConfig,
  isChatReadEnabled,
} from "./config";
import {
  CHAT_READ_PKCE_COOKIE_NAME,
  CHAT_READ_STATE_COOKIE_NAME,
} from "./constants";
import { runChatReadFirstSync } from "./connect";
import { createTeamsClientForConnection } from "./teams-token";
import {
  ChatReadOAuthFailure,
  completeSlackChatReadOAuth,
  completeTeamsChatReadOAuth,
  validateChatReadState,
} from "./oauth";
import { createTeamsChatSubscriptions } from "./webhooks";

/**
 * Finishes the read-only OAuth handshake and starts the first sync.
 *
 * A failure redirects back to settings with a reason and stores nothing: the
 * notification bot's own callback (`/api/slack/callback`) is untouched, and so
 * is its `MessagingChannel` row.
 */
export async function handleChatReadSlackCallback(
  request: NextRequest,
  logger: Logger,
): Promise<NextResponse> {
  const config = getSlackChatReadConfig();
  if (!isChatReadEnabled() || !config) {
    return notConfigured(logger);
  }

  const searchParams = request.nextUrl.searchParams;
  const code = searchParams.get("code");
  const receivedState = searchParams.get("state");
  const oauthError = searchParams.get("error");
  const storedState = request.cookies.get(
    CHAT_READ_STATE_COOKIE_NAME.SLACK,
  )?.value;

  const { redirectUrl, response } = settingsRedirect(
    storedState,
    CHAT_READ_STATE_COOKIE_NAME.SLACK,
  );

  if (oauthError) {
    logger.warn("Slack chat read callback returned an OAuth error", {
      oauthError,
    });
    return fail(redirectUrl, response, "provider_denied");
  }
  if (!code) return fail(redirectUrl, response, "missing_code");

  let emailAccountId: string;
  try {
    emailAccountId = validateChatReadState({
      provider: ChatReadProvider.SLACK,
      receivedState,
      storedState,
    }).emailAccountId;
  } catch (error) {
    return failFromError(error, redirectUrl, response, logger);
  }

  try {
    const { connectionId, workspaceId } = await completeSlackChatReadOAuth({
      code,
      clientId: config.clientId,
      clientSecret: config.clientSecret,
      redirectUri: chatReadSlackRedirectUri(),
      emailAccountId,
      logger,
    });

    startFirstSync({ connectionId, provider: ChatReadProvider.SLACK, logger });

    redirectUrl.searchParams.set("chat_read_connected", "slack");
    redirectUrl.searchParams.set("chat_read_workspace", workspaceId);
    return NextResponse.redirect(redirectUrl, { headers: response.headers });
  } catch (error) {
    return failFromError(error, redirectUrl, response, logger);
  }
}

export async function handleChatReadTeamsCallback(
  request: NextRequest,
  logger: Logger,
): Promise<NextResponse> {
  const config = getTeamsChatReadConfig();
  if (!isChatReadEnabled() || !config) {
    return notConfigured(logger);
  }

  const searchParams = request.nextUrl.searchParams;
  const code = searchParams.get("code");
  const receivedState = searchParams.get("state");
  const oauthError = searchParams.get("error");
  const storedState = request.cookies.get(
    CHAT_READ_STATE_COOKIE_NAME.TEAMS,
  )?.value;
  const codeVerifier = request.cookies.get(CHAT_READ_PKCE_COOKIE_NAME)?.value;

  const { redirectUrl, response } = settingsRedirect(
    storedState,
    CHAT_READ_STATE_COOKIE_NAME.TEAMS,
  );
  response.cookies.delete(CHAT_READ_PKCE_COOKIE_NAME);

  if (oauthError) {
    // Microsoft reports a personal-account sign-in here as well as on the
    // profile check; both land on the same clean refusal.
    logger.warn("Teams chat read callback returned an OAuth error", {
      oauthError,
    });
    return fail(redirectUrl, response, "provider_denied");
  }
  if (!code) return fail(redirectUrl, response, "missing_code");
  if (!codeVerifier) return fail(redirectUrl, response, "missing_code");

  let emailAccountId: string;
  try {
    emailAccountId = validateChatReadState({
      provider: ChatReadProvider.TEAMS,
      receivedState,
      storedState,
    }).emailAccountId;
  } catch (error) {
    return failFromError(error, redirectUrl, response, logger);
  }

  try {
    const { connectionId, workspaceId } = await completeTeamsChatReadOAuth({
      code,
      codeVerifier,
      clientId: config.clientId,
      clientSecret: config.clientSecret,
      redirectUri: chatReadTeamsRedirectUri(),
      tenantId: config.tenantId,
      emailAccountId,
      logger,
    });

    startFirstSync({ connectionId, provider: ChatReadProvider.TEAMS, logger });

    redirectUrl.searchParams.set("chat_read_connected", "teams");
    redirectUrl.searchParams.set("chat_read_workspace", workspaceId);
    return NextResponse.redirect(redirectUrl, { headers: response.headers });
  } catch (error) {
    return failFromError(error, redirectUrl, response, logger);
  }
}

/** The first sync is long; it runs after the redirect has been sent. */
function startFirstSync(input: {
  connectionId: string;
  provider: ChatReadProvider;
  logger: Logger;
}): void {
  after(async () => {
    try {
      await runChatReadFirstSync(input);
    } catch (error) {
      input.logger.warn("Chat read first sync failed", {
        connectionId: input.connectionId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  });
}

/**
 * Subscribes a Teams connection whose subscriptions lapsed while it was
 * disconnected from live updates. Only ever reached through an authenticated
 * route.
 */
export async function resubscribeTeamsChatRead(input: {
  connectionId: string;
  logger: Logger;
}): Promise<number> {
  const config = getTeamsChatReadConfig();
  if (!config) return 0;

  const connection = await prisma.chatReadConnection.findUnique({
    where: { id: input.connectionId },
  });
  if (!connection?.isConnected) return 0;

  const client = await createTeamsClientForConnection(connection, input.logger);
  if (!client) return 0;

  return createTeamsChatSubscriptions({
    connectionId: connection.id,
    client,
    notificationUrl: chatReadTeamsNotificationUrl(),
    clientStateSecret: config.notificationSecret,
    logger: input.logger,
  });
}

function settingsRedirect(
  storedState: string | undefined,
  cookieName: string,
): { redirectUrl: URL; response: NextResponse } {
  const accountFromState = readEmailAccountId(storedState);
  const redirectUrl = accountFromState
    ? new URL(chatReadSettingsUrl(accountFromState))
    : new URL("/", env.NEXT_PUBLIC_BASE_URL);
  const response = NextResponse.redirect(redirectUrl);
  response.cookies.delete(cookieName);
  return { redirectUrl, response };
}

function notConfigured(logger: Logger): NextResponse {
  logger.warn("Chat read callback hit an unconfigured integration");
  return NextResponse.json(
    { error: "Chat read integration not configured" },
    { status: 503 },
  );
}

function fail(
  redirectUrl: URL,
  response: NextResponse,
  reason: string,
): NextResponse {
  redirectUrl.searchParams.set("chat_read_error", reason);
  return NextResponse.redirect(redirectUrl, { headers: response.headers });
}

function failFromError(
  error: unknown,
  redirectUrl: URL,
  response: NextResponse,
  logger: Logger,
): NextResponse {
  const reason =
    error instanceof ChatReadOAuthFailure ? error.reason : "provider_error";
  logger.warn("Chat read callback failed", { reason });
  return fail(redirectUrl, response, reason);
}

/**
 * Reads the account out of the stored state cookie only to build the redirect
 * target, and only after the signature verifies. Authorization still happens in
 * `validateChatReadState`, which also compares it with the received state.
 */
function readEmailAccountId(storedState: string | undefined): string | null {
  if (!storedState) return null;
  try {
    const payload = parseSignedOAuthState<{ emailAccountId?: unknown }>(
      storedState,
    );
    return typeof payload.emailAccountId === "string"
      ? payload.emailAccountId
      : null;
  } catch {
    return null;
  }
}

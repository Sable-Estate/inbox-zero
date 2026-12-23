import { NextResponse } from "next/server";
import { withEmailAccount } from "@/utils/middleware";
import { oauthStateCookieOptions } from "@/utils/oauth/state";
import {
  chatReadTeamsRedirectUri,
  getTeamsChatReadConfig,
  isChatReadEnabled,
} from "@/utils/messaging/chat-read/config";
import {
  CHAT_READ_PKCE_COOKIE_NAME,
  CHAT_READ_STATE_COOKIE_NAME,
} from "@/utils/messaging/chat-read/constants";
import {
  buildTeamsChatReadAuthUrl,
  createTeamsPkcePair,
} from "@/utils/messaging/chat-read/oauth";

export type GetChatReadTeamsAuthUrlResponse = { url: string };

/**
 * Starts the opt-in, read-only Teams connection. It consents to `Chat.Read`
 * only and is separate from both the existing Microsoft mail sign-in and the
 * Teams notification bot.
 */
export const GET = withEmailAccount(
  "chat-read/teams/auth-url",
  async (request) => {
    const { emailAccountId } = request.auth;
    const config = getTeamsChatReadConfig();

    if (!isChatReadEnabled() || !config) {
      return NextResponse.json(
        { error: "Chat read integration not configured" },
        { status: 503 },
      );
    }

    const { codeVerifier, codeChallenge } = createTeamsPkcePair();
    const { url, state } = buildTeamsChatReadAuthUrl({
      emailAccountId,
      redirectUri: chatReadTeamsRedirectUri(),
      clientId: config.clientId,
      tenantId: config.tenantId,
      codeChallenge,
    });

    const response = NextResponse.json<GetChatReadTeamsAuthUrlResponse>({
      url,
    });
    response.cookies.set(
      CHAT_READ_STATE_COOKIE_NAME.TEAMS,
      state,
      oauthStateCookieOptions,
    );
    response.cookies.set(
      CHAT_READ_PKCE_COOKIE_NAME,
      codeVerifier,
      oauthStateCookieOptions,
    );
    return response;
  },
);

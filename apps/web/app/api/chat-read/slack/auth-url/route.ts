import { NextResponse } from "next/server";
import { withEmailAccount } from "@/utils/middleware";
import { oauthStateCookieOptions } from "@/utils/oauth/state";
import {
  chatReadSlackRedirectUri,
  getSlackChatReadConfig,
  isChatReadEnabled,
} from "@/utils/messaging/chat-read/config";
import { CHAT_READ_STATE_COOKIE_NAME } from "@/utils/messaging/chat-read/constants";
import { buildSlackChatReadAuthUrl } from "@/utils/messaging/chat-read/oauth";

export type GetChatReadSlackAuthUrlResponse = { url: string };

/**
 * Starts the opt-in, read-only Slack connection. It asks for `user_scope` only
 * — the notification bot's install and its `MessagingChannel` row are not read
 * or written here.
 */
export const GET = withEmailAccount(
  "chat-read/slack/auth-url",
  async (request) => {
    const { emailAccountId } = request.auth;
    const config = getSlackChatReadConfig();

    if (!isChatReadEnabled() || !config) {
      return NextResponse.json(
        { error: "Chat read integration not configured" },
        { status: 503 },
      );
    }

    const { url, state } = buildSlackChatReadAuthUrl({
      emailAccountId,
      redirectUri: chatReadSlackRedirectUri(),
      clientId: config.clientId,
    });

    const response = NextResponse.json<GetChatReadSlackAuthUrlResponse>({
      url,
    });
    response.cookies.set(
      CHAT_READ_STATE_COOKIE_NAME.SLACK,
      state,
      oauthStateCookieOptions,
    );
    return response;
  },
);

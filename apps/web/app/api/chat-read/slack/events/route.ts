import { NextResponse } from "next/server";
import { withError } from "@/utils/middleware";
import {
  getSlackChatReadConfig,
  isChatReadEnabled,
} from "@/utils/messaging/chat-read/config";
import { handleChatReadSlackEvent } from "@/utils/messaging/chat-read/webhooks";

export const maxDuration = 60;

/**
 * Slack Events API endpoint for the read connection. Separate from the bot's
 * `/api/slack/events` and verified with its own signing secret, so the bot's
 * event stream is unchanged.
 */
export const POST = withError("chat-read/slack/events", async (request) => {
  const config = getSlackChatReadConfig();
  if (!isChatReadEnabled() || !config) {
    return NextResponse.json(
      { error: "Chat read integration not configured" },
      { status: 503 },
    );
  }

  const result = await handleChatReadSlackEvent({
    rawBody: await request.text(),
    timestamp: request.headers.get("x-slack-request-timestamp") ?? "",
    signature: request.headers.get("x-slack-signature") ?? "",
    signingSecret: config.signingSecret,
    logger: request.logger,
  });

  return NextResponse.json(result.body ?? {}, {
    status: result.status,
    ...(result.contentType
      ? { headers: { "Content-Type": result.contentType } }
      : {}),
  });
});

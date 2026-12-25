import { NextResponse } from "next/server";
import { withError } from "@/utils/middleware";
import { hasCronSecret, hasPostCronSecret } from "@/utils/cron";
import { captureException } from "@/utils/error";
import { CHAT_READ_RUN_MAX_MS } from "@/utils/messaging/chat-read/constants";
import { isChatReadEnabled } from "@/utils/messaging/chat-read/config";
import { purgeExpiredChatMessages } from "@/utils/messaging/chat-read/store";
import {
  maintainSlackChatRead,
  maintainTeamsChatRead,
} from "@/utils/messaging/chat-read/connect";

export const maxDuration = 300;

/**
 * Renews Teams change-notification subscriptions, polls any connection whose
 * subscription lapsed, and reads Slack connections again, so a missed webhook
 * costs latency and never messages. Teams renewals run first; the whole run
 * takes at most 200 seconds. Uses the existing cron secret and schedule.
 */
export const GET = withError("chat read", async (request) => {
  if (!hasCronSecret(request)) {
    captureException(
      new Error("Unauthorized request: api/cron/chat-read-teams"),
    );
    return new Response("Unauthorized", { status: 401 });
  }
  return run(request.logger);
});

export const POST = withError("chat read", async (request) => {
  if (!(await hasPostCronSecret(request))) {
    captureException(
      new Error("Unauthorized request: api/cron/chat-read-teams"),
    );
    return new Response("Unauthorized", { status: 401 });
  }
  return run(request.logger);
});

async function run(
  logger: Parameters<typeof maintainTeamsChatRead>[0]["logger"],
) {
  if (!isChatReadEnabled()) {
    return NextResponse.json({ skipped: "chat_read_disabled" });
  }
  const deadlineAt = Date.now() + CHAT_READ_RUN_MAX_MS;
  const purged = await purgeExpiredChatMessages({ now: Date.now() });
  const teams = await maintainTeamsChatRead({ logger });
  const slack = await maintainSlackChatRead({ logger, deadlineAt });
  logger.info("Chat read finished", { teams, slack, purged });
  return NextResponse.json({ ...teams, slack, purged });
}

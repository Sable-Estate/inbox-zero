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
  const deadlineAt = Date.now() + CHAT_READ_RUN_MAX_MS;
  let reads: Record<string, unknown> = { skipped: "chat_read_disabled" };
  if (isChatReadEnabled()) {
    const teams = await maintainTeamsChatRead({ logger, deadlineAt });
    const slack = await maintainSlackChatRead({ logger, deadlineAt });
    reads = { ...teams, slack };
  }

  // After the reads and inside what is left of the run, also with reading
  // switched off: the 30 days apply to what is stored either way.
  const purged = await purgeExpiredChatMessages({
    now: Date.now(),
    deadlineAt,
  }).catch((error: unknown) => {
    captureException(error);
    logger.error("Chat read clean-up failed", {
      error: error instanceof Error ? error.message : String(error),
    });
    return null;
  });
  logger.info("Chat read finished", { ...reads, purged });
  return NextResponse.json({ ...reads, purged });
}

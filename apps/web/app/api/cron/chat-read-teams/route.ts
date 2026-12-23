import { NextResponse } from "next/server";
import { withError } from "@/utils/middleware";
import { hasCronSecret, hasPostCronSecret } from "@/utils/cron";
import { captureException } from "@/utils/error";
import { isChatReadEnabled } from "@/utils/messaging/chat-read/config";
import { maintainTeamsChatRead } from "@/utils/messaging/chat-read/connect";

export const maxDuration = 300;

/**
 * Renews Teams change-notification subscriptions and polls any connection
 * whose subscription lapsed, so a missed webhook costs latency and never
 * messages. Uses the existing cron secret and no new deploy schedule.
 */
export const GET = withError("cron/chat-read-teams", async (request) => {
  if (!hasCronSecret(request)) {
    captureException(
      new Error("Unauthorized request: api/cron/chat-read-teams"),
    );
    return new Response("Unauthorized", { status: 401 });
  }
  return run(request.logger);
});

export const POST = withError("cron/chat-read-teams", async (request) => {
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
  const result = await maintainTeamsChatRead({ logger });
  logger.info("Teams chat read maintenance finished", result);
  return NextResponse.json(result);
}

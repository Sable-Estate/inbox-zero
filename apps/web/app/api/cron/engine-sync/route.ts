import { NextResponse } from "next/server";
import { withError } from "@/utils/middleware";
import { hasCronSecret, hasPostCronSecret } from "@/utils/cron";
import { captureException } from "@/utils/error";
import "@/utils/engine/mail/register";
import "@/utils/engine/calendar/register";
import { runEngineSync } from "@/utils/engine/run";
import { runStoreFeeds } from "@/utils/engine/store-feeds/run";
import { createScopedLogger } from "@/utils/logger";

const logger = createScopedLogger("engine-store-feeds");

export const maxDuration = 300;

export const GET = withError("cron/engine-sync", async (request) => {
  if (!hasCronSecret(request)) {
    captureException(new Error("Unauthorized request: api/cron/engine-sync"));
    return new Response("Unauthorized", { status: 401 });
  }
  return NextResponse.json(await run());
});

export const POST = withError("cron/engine-sync", async (request) => {
  if (!(await hasPostCronSecret(request))) {
    captureException(
      new Error("Unauthorized cron request: api/cron/engine-sync"),
    );
    return new Response("Unauthorized", { status: 401 });
  }
  return NextResponse.json(await run());
});

async function run() {
  try {
    await runStoreFeeds();
  } catch (error) {
    logger.error("Store feeds crashed", {
      error: error instanceof Error ? error.name : "error",
    });
  }
  return await runEngineSync();
}

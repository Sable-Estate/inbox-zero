import { NextResponse } from "next/server";
import { withError } from "@/utils/middleware";
import { hasCronSecret, hasPostCronSecret } from "@/utils/cron";
import { captureException } from "@/utils/error";
import "@/utils/engine/mail/register";
import "@/utils/engine/calendar/register";
import { runEngineSync } from "@/utils/engine/run";
import { runAddressBooks } from "@/utils/engine/address-books/run";
import { runSignatureLinks } from "@/utils/engine/address-books/signature-links";
import { createRunClock } from "@/utils/engine/run-clock";
import { sendDueTagChanges } from "@/utils/engine/tags/changes";
import { runStoreFeeds } from "@/utils/engine/store-feeds/run";
import { runRefSync } from "@/utils/refs/sync";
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
  const start = new Date();
  const clock = createRunClock(start);
  const summary = await runEngineSync(start, clock);
  if (summary.engine === "off") return summary;
  // After the batches, so that an item of the last minutes is indexed first.
  try {
    await sendDueTagChanges();
  } catch (error) {
    logger.error("Tag changes crashed", {
      error: error instanceof Error ? error.name : "error",
    });
  }
  // Last, within the same time as the rest of the run.
  try {
    await runAddressBooks(clock);
  } catch (error) {
    logger.error("Address books crashed", {
      error: error instanceof Error ? error.name : "error",
    });
  }
  try {
    await runSignatureLinks(clock);
  } catch (error) {
    logger.error("Signature links crashed", {
      error: error instanceof Error ? error.name : "error",
    });
  }
  // Short ids last, on the same clock, so a slow engine cannot hold up the
  // steps above. One refused thing or person does not stop the others.
  try {
    await runRefSync(clock);
  } catch (error) {
    logger.error("Ref sync crashed", {
      error: error instanceof Error ? error.name : "error",
    });
  }
  return summary;
}

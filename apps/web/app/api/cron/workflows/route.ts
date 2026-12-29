import { NextResponse } from "next/server";
import { withError } from "@/utils/middleware";
import { hasCronSecret, hasPostCronSecret } from "@/utils/cron";
import { captureException } from "@/utils/error";
import { getEngineConfig } from "@/utils/engine/config";
import { createScopedLogger } from "@/utils/logger";
import { runWorkflowPass } from "@/utils/workflows/runner/pass";

export const maxDuration = 300;

const logger = createScopedLogger("cron/workflows");

export const GET = withError("cron/workflows", async (request) => {
  if (!hasCronSecret(request)) {
    captureException(new Error("Unauthorized request: api/cron/workflows"));
    return new Response("Unauthorized", { status: 401 });
  }
  return runPass();
});

export const POST = withError("cron/workflows", async (request) => {
  if (!(await hasPostCronSecret(request))) {
    captureException(
      new Error("Unauthorized cron request: api/cron/workflows"),
    );
    return new Response("Unauthorized", { status: 401 });
  }
  return runPass();
});

async function runPass() {
  if (!getEngineConfig()) return NextResponse.json({ engine: "off" });

  try {
    return NextResponse.json(await runWorkflowPass({ logger }));
  } catch (error) {
    logger.error("Workflow pass failed", {
      errorName: error instanceof Error ? error.name : "unknown",
    });
    return NextResponse.json(
      { error: "Workflow pass failed" },
      { status: 500 },
    );
  }
}

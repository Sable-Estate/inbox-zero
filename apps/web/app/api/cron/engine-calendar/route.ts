import { NextResponse } from "next/server";
import { withError } from "@/utils/middleware";
import { hasCronSecret, hasPostCronSecret } from "@/utils/cron";
import { captureException } from "@/utils/error";
import { runEngineCalendar } from "@/utils/engine/calendar/run";

export const maxDuration = 300;

export const GET = withError("cron/engine-calendar", async (request) => {
  if (!hasCronSecret(request)) {
    captureException(
      new Error("Unauthorized request: api/cron/engine-calendar"),
    );
    return new Response("Unauthorized", { status: 401 });
  }
  return NextResponse.json(await runEngineCalendar());
});

export const POST = withError("cron/engine-calendar", async (request) => {
  if (!(await hasPostCronSecret(request))) {
    captureException(
      new Error("Unauthorized cron request: api/cron/engine-calendar"),
    );
    return new Response("Unauthorized", { status: 401 });
  }
  return NextResponse.json(await runEngineCalendar());
});

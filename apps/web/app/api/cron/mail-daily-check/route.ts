import { NextResponse } from "next/server";
import { withError } from "@/utils/middleware";
import { hasCronSecret, hasPostCronSecret } from "@/utils/cron";
import { captureException } from "@/utils/error";
import { runMailDailyCheck } from "@/utils/mail-daily-check/run";

export const maxDuration = 300;

export const GET = withError("cron/mail-daily-check", async (request) => {
  if (!hasCronSecret(request)) {
    captureException(
      new Error("Unauthorized request: api/cron/mail-daily-check"),
    );
    return new Response("Unauthorized", { status: 401 });
  }
  return NextResponse.json(await runMailDailyCheck());
});

export const POST = withError("cron/mail-daily-check", async (request) => {
  if (!(await hasPostCronSecret(request))) {
    captureException(
      new Error("Unauthorized cron request: api/cron/mail-daily-check"),
    );
    return new Response("Unauthorized", { status: 401 });
  }
  return NextResponse.json(await runMailDailyCheck());
});

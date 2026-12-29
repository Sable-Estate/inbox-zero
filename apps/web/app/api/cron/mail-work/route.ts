import { NextResponse } from "next/server";
import { withError } from "@/utils/middleware";
import { hasCronSecret, hasPostCronSecret } from "@/utils/cron";
import { captureException } from "@/utils/error";
import { runMailWork } from "@/utils/mail-work/run";

export const maxDuration = 300;

export const GET = withError("cron/mail-work", async (request) => {
  if (!hasCronSecret(request)) {
    captureException(new Error("Unauthorized request: api/cron/mail-work"));
    return new Response("Unauthorized", { status: 401 });
  }
  return NextResponse.json(await runMailWork());
});

export const POST = withError("cron/mail-work", async (request) => {
  if (!(await hasPostCronSecret(request))) {
    captureException(
      new Error("Unauthorized cron request: api/cron/mail-work"),
    );
    return new Response("Unauthorized", { status: 401 });
  }
  return NextResponse.json(await runMailWork());
});

import { NextResponse } from "next/server";
import { withError } from "@/utils/middleware";
import { hasCronSecret, hasPostCronSecret } from "@/utils/cron";
import { captureException } from "@/utils/error";
import { runEngineMail } from "@/utils/engine/mail/run";

export const maxDuration = 300;

export const GET = withError("cron/engine-mail", async (request) => {
  if (!hasCronSecret(request)) {
    captureException(new Error("Unauthorized request: api/cron/engine-mail"));
    return new Response("Unauthorized", { status: 401 });
  }
  return NextResponse.json(await runEngineMail());
});

export const POST = withError("cron/engine-mail", async (request) => {
  if (!(await hasPostCronSecret(request))) {
    captureException(
      new Error("Unauthorized cron request: api/cron/engine-mail"),
    );
    return new Response("Unauthorized", { status: 401 });
  }
  return NextResponse.json(await runEngineMail());
});

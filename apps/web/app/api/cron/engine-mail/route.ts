import { NextResponse } from "next/server";
import { withError } from "@/utils/middleware";
import { hasCronSecret, hasPostCronSecret } from "@/utils/cron";
import { captureException } from "@/utils/error";
import { runEngineMail } from "@/utils/engine/mail/run";
import { runProjectWorker } from "@/utils/projects/worker";

export const maxDuration = 300;

export const GET = withError("cron/engine-mail", async (request) => {
  if (!hasCronSecret(request)) {
    captureException(new Error("Unauthorized request: api/cron/engine-mail"));
    return new Response("Unauthorized", { status: 401 });
  }
  return NextResponse.json(await runCron());
});

export const POST = withError("cron/engine-mail", async (request) => {
  if (!(await hasPostCronSecret(request))) {
    captureException(
      new Error("Unauthorized cron request: api/cron/engine-mail"),
    );
    return new Response("Unauthorized", { status: 401 });
  }
  return NextResponse.json(await runCron());
});

// The worker of project copies goes first and stops after 40 seconds; the mail
// reader then has its own 200 of the route's 300.
async function runCron() {
  const projects = await runProjectWorker({ budgetMs: 40_000 });
  const mail = await runEngineMail();
  return projects.engine === "on" ? { ...mail, projects } : mail;
}

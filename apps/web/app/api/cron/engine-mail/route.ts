import { NextResponse } from "next/server";
import { withError } from "@/utils/middleware";
import { hasCronSecret, hasPostCronSecret } from "@/utils/cron";
import { captureException } from "@/utils/error";
import { runEngineMail } from "@/utils/engine/mail/run";
import { createRunClock } from "@/utils/engine/run-clock";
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

const WORKER_MS = 40 * 1000;
const MAIL_MS = 200 * 1000;
const SAFETY_MS = 20 * 1000;

// The worker of project copies goes first and stops after 40 seconds; the mail
// reader then has up to 200 more. A step of the worker can run past its 40
// seconds, so the mail reader gets what is left of the route's 300 (less a
// margin) when that is less than 200: together they stay below the limit.
async function runCron() {
  const began = Date.now();
  const projects = await runProjectWorker({ budgetMs: WORKER_MS });
  const left = maxDuration * 1000 - SAFETY_MS - (Date.now() - began);
  const mail = await runEngineMail(
    new Date(),
    createRunClock(new Date(), undefined, Math.max(0, Math.min(MAIL_MS, left))),
  );
  return projects.engine === "on" ? { ...mail, projects } : mail;
}

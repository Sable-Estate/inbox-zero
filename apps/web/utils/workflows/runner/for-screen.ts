import prisma from "@/utils/prisma";
import { createScopedLogger } from "@/utils/logger";
import { EngineHttpError, readWorkflow } from "@/utils/engine/client";
import { getEngineConfig } from "@/utils/engine/config";
import {
  cancelHeldEmail,
  findScheduledEmail,
} from "@/utils/scheduled-email/service";
import { loadPerson } from "@/utils/workflows/runner/person";
import {
  finishStart,
  startRun,
  type StartResult,
} from "@/utils/workflows/runner/start";
import { releaseRunLease, takeRunLease } from "@/utils/workflows/runner/store";
import { type RunState, runStateSchema } from "@/utils/workflows/runner/state";

const logger = createScopedLogger("workflow-for-screen");

// Runs of one workflow that are not finished: a person has a handful at most.
const MAX_OPEN_RUNS = 200;

// A second press looks at the run up to 200 times, 100 ms apart; each look
// also takes the time of its own database calls, so the wait is counted in
// looks and is not a fixed number of seconds.
const WAIT_LOOKS = 200;
const WAIT_STEP_MS = 100;

// The three calls the Workflows screen makes, and the question it asks before
// it deletes a copy. Each one is for the signed-in person only: a workflow, run
// or step of somebody else is the same as one that does not exist.

export type StartByHand =
  | { runId: string }
  | {
      problem: "off" | "gone" | "not_started" | "starting" | "unreachable";
    };

// A press starts one run; the same click again finds that run. Otherwise the
// answer says why nothing was started: the engine is off, does not answer,
// does not know the workflow, did not start it, or the first press of the same
// click is still at work.
export async function startWorkflowByHand({
  userId,
  workflowId,
  clickId,
}: {
  userId: string;
  workflowId: string;
  clickId: string;
}): Promise<StartByHand> {
  if (!getEngineConfig()) return { problem: "off" };
  const enginePerson = await prisma.enginePerson.findFirst({
    where: { userId, retiredAt: null },
    select: { id: true },
  });
  if (!enginePerson) return { problem: "not_started" };
  const person = await loadPerson(enginePerson.id);
  if (!person) return { problem: "not_started" };

  // Asked first, so that an engine that is down leaves no row to start later.
  try {
    await readWorkflow(person.subject, workflowId);
  } catch (error) {
    if (!(error instanceof EngineHttpError)) throw error;
    if (error.status === 404) return { problem: "gone" };
    return { problem: error.status === 403 ? "not_started" : "unreachable" };
  }

  const runKey = `hand:${clickId}`;
  const findOpen = () =>
    prisma.workflowRun.findFirst({
      where: {
        personId: person.personId,
        workflowId,
        byHand: true,
        finishedAt: null,
      },
      select: { id: true, engineRunId: true, runKey: true, state: true },
      orderBy: { createdAt: "desc" },
    });

  // A second window, or a press long after the first, opens the run by hand
  // that is still open. The database allows one: an insert that meets it
  // makes nothing, and the press goes on with the run that is there.
  const now = new Date();
  let open = await findOpen();
  let result: StartResult | null = null;
  if (!open) {
    result = await startRun({
      person,
      workflowId,
      runKey,
      byHand: true,
      trigger: null,
      now,
      logger,
    });
    open = await findOpen();
  }
  if (open?.engineRunId) return { runId: open.engineRunId };

  if (!open) {
    if (result === "exists") {
      // The same click again after its run is over: the run it made.
      const made = await prisma.workflowRun.findUnique({
        where: {
          personId_workflowId_runKey: {
            personId: person.personId,
            workflowId,
            runKey,
          },
        },
        select: { engineRunId: true },
      });
      if (made?.engineRunId) return { runId: made.engineRunId };
      return { problem: "not_started" };
    }
    return {
      problem: result === "not_started" ? "not_started" : "unreachable",
    };
  }

  // A start that stopped on its way, one this press could not lease, or one
  // still at work: take it over when nobody holds it, then wait for whoever
  // does.
  for (let look = 0; look < WAIT_LOOKS; look++) {
    const lookAt = new Date();
    const lease = await takeRunLease(open.id, lookAt);
    if (lease) {
      try {
        const again = await finishStart({
          rowId: open.id,
          lease,
          person,
          now: lookAt,
          logger,
        });
        if (again === "not_started") return { problem: "not_started" };
        if (again === "retry") {
          await dropUnstarted(open.id);
          return { problem: "unreachable" };
        }
      } finally {
        await releaseRunLease(lease);
      }
    }
    const row = await prisma.workflowRun.findUnique({
      where: { id: open.id },
      select: { engineRunId: true, finishedAt: true },
    });
    if (!row) return { problem: "unreachable" };
    if (row.engineRunId) return { runId: row.engineRunId };
    if (row.finishedAt) return { problem: "not_started" };
    await sleep(WAIT_STEP_MS);
  }
  return { problem: "starting" };
}

// Takes the letters of this workflow back that still wait. The run settles at
// its next pass; a letter that is already on its way stays as it is.
export async function stopWorkflow({
  userId,
  workflowId,
}: {
  userId: string;
  workflowId: string;
}): Promise<void> {
  // A letter that is only saved is taken too: the cancelled mark it leaves
  // keeps the runner from holding it afterwards.
  const letters = await sendingLetters(userId, workflowId);
  let failed: unknown = null;
  for (const letter of letters) {
    try {
      await cancelHeldEmail(letter.emailAccountId, letter.id);
    } catch (error) {
      failed = error;
    }
  }
  if (failed) throw failed;
}

// True only for a letter of this person that is still held: a run that has not
// finished and a ScheduledEmail that has not left.
export async function hasWaitingMail({
  userId,
  workflowId,
}: {
  userId: string;
  workflowId: string;
}): Promise<boolean> {
  return (await heldLetters(userId, workflowId)).length > 0;
}

// "cancelled" and "too_late" are one atomic answer about the letter, so a
// letter that left is never reported as taken back.
export async function undoWorkflowSend({
  userId,
  runId,
  stepId,
}: {
  userId: string;
  runId: string;
  stepId: string;
}): Promise<"cancelled" | "too_late"> {
  const row = await prisma.workflowRun.findFirst({
    where: { userId, engineRunId: runId, finishedAt: null },
    select: { state: true },
  });
  if (!row) return "too_late";
  const state = parseState(row.state);
  if (state?.phase !== "sending") return "too_late";
  if (state.send.stepId !== stepId) return "too_late";
  const { emailAccountId } = state.send.letter;
  if (!(await ownsMailbox(userId, emailAccountId))) return "too_late";
  return cancelHeldEmail(emailAccountId, state.send.id);
}

async function sendingLetters(userId: string, workflowId: string) {
  const runs = await prisma.workflowRun.findMany({
    where: { userId, workflowId, finishedAt: null },
    select: { state: true },
    orderBy: { createdAt: "desc" },
    take: MAX_OPEN_RUNS,
  });
  const letters: { emailAccountId: string; id: string; held: boolean }[] = [];
  for (const run of runs) {
    const state = parseState(run.state);
    if (state?.phase !== "sending") continue;
    const { emailAccountId } = state.send.letter;
    if (!(await ownsMailbox(userId, emailAccountId))) continue;
    letters.push({
      emailAccountId,
      id: state.send.id,
      held: state.send.stage === "held",
    });
  }
  return letters;
}

async function heldLetters(userId: string, workflowId: string) {
  const held: { emailAccountId: string; id: string }[] = [];
  for (const letter of await sendingLetters(userId, workflowId)) {
    if (!letter.held) continue;
    const email = await findScheduledEmail(letter.emailAccountId, letter.id);
    if (!email?.heldForUndo) continue;
    if (email.status !== "PENDING" && email.status !== "BLOCKED_AUTH") continue;
    held.push(letter);
  }
  return held;
}

async function dropUnstarted(rowId: string) {
  await prisma.workflowRun.deleteMany({
    where: { id: rowId, engineRunId: null },
  });
}

async function ownsMailbox(userId: string, emailAccountId: string) {
  const account = await prisma.emailAccount.findFirst({
    where: { id: emailAccountId, userId },
    select: { id: true },
  });
  return !!account;
}

function parseState(value: unknown): RunState | null {
  const parsed = runStateSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}

function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

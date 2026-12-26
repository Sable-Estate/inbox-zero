import prisma from "@/utils/prisma";
import { createScopedLogger } from "@/utils/logger";
import { EngineHttpError, readWorkflow } from "@/utils/engine/client";
import { getEngineConfig } from "@/utils/engine/config";
import {
  cancelHeldEmail,
  findScheduledEmail,
} from "@/utils/scheduled-email/service";
import { loadPerson } from "@/utils/workflows/runner/person";
import { finishStart, startRun } from "@/utils/workflows/runner/start";
import { releaseRunLease, takeRunLease } from "@/utils/workflows/runner/store";
import { type RunState, runStateSchema } from "@/utils/workflows/runner/state";

const logger = createScopedLogger("workflow-for-screen");

// Runs of one workflow that are not finished: a person has a handful at most.
const MAX_OPEN_RUNS = 200;

// A second press waits for the first at most 20 × 100 ms.
const WAIT_LOOKS = 20;
const WAIT_STEP_MS = 100;

// The three calls the Workflows screen makes, and the question it asks before
// it deletes a copy. Each one is for the signed-in person only: a workflow, run
// or step of somebody else is the same as one that does not exist.

// A press starts one run; the same click again finds that run. Null means
// nothing was started: the engine is off, does not answer, or does not know the
// workflow for this person.
export async function startWorkflowByHand({
  userId,
  workflowId,
  clickId,
}: {
  userId: string;
  workflowId: string;
  clickId: string;
}): Promise<{ runId: string } | null> {
  if (!getEngineConfig()) return null;
  const enginePerson = await prisma.enginePerson.findFirst({
    where: { userId, retiredAt: null },
    select: { id: true },
  });
  if (!enginePerson) return null;
  const person = await loadPerson(enginePerson.id);
  if (!person) return null;

  // Asked first, so that an engine that is down leaves no row to start later.
  try {
    await readWorkflow(person.subject, workflowId);
  } catch (error) {
    if (error instanceof EngineHttpError) return null;
    throw error;
  }

  const runKey = `hand:${clickId}`;
  const now = new Date();
  const result = await startRun({
    person,
    workflowId,
    runKey,
    byHand: true,
    trigger: null,
    now,
    logger,
  });

  const key = {
    personId_workflowId_runKey: {
      personId: person.personId,
      workflowId,
      runKey,
    },
  };
  let row = await prisma.workflowRun.findUnique({ where: key });
  if (result === "exists" && row && !row.engineRunId) {
    // The first press is still on its way, or died on the way: the engine
    // answers the same run key with the same run.
    const lease = await takeRunLease(row.id, now);
    if (lease) {
      try {
        await finishStart({ rowId: row.id, lease, person, now, logger });
      } finally {
        await releaseRunLease(lease);
      }
    }
    for (let look = 0; look < WAIT_LOOKS; look++) {
      row = await prisma.workflowRun.findUnique({ where: key });
      if (!row || row.engineRunId) break;
      await sleep(WAIT_STEP_MS);
    }
  }
  if (row?.engineRunId) return { runId: row.engineRunId };

  // Only the press that made the row may take it away again: not started, and
  // not to be started later behind the person's back.
  if (result !== "exists" && row && isStarting(row.state)) {
    await prisma.workflowRun.deleteMany({
      where: { id: row.id, engineRunId: null },
    });
  }
  return null;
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
  const waiting = await heldLetters(userId, workflowId);
  for (const letter of waiting) {
    await cancelHeldEmail(letter.emailAccountId, letter.id);
  }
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
  const waiting = await heldLetters(userId, workflowId);
  return waiting.length > 0;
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
  if (state.send.stepId !== stepId || state.send.stage !== "held")
    return "too_late";
  const { emailAccountId } = state.send.letter;
  if (!(await ownsMailbox(userId, emailAccountId))) return "too_late";
  return cancelHeldEmail(emailAccountId, state.send.id);
}

async function heldLetters(userId: string, workflowId: string) {
  const runs = await prisma.workflowRun.findMany({
    where: { userId, workflowId, finishedAt: null },
    select: { state: true },
    orderBy: { createdAt: "asc" },
    take: MAX_OPEN_RUNS,
  });
  const held: { emailAccountId: string; id: string }[] = [];
  for (const run of runs) {
    const state = parseState(run.state);
    if (state?.phase !== "sending" || state.send.stage !== "held") continue;
    const { emailAccountId } = state.send.letter;
    if (!(await ownsMailbox(userId, emailAccountId))) continue;
    const email = await findScheduledEmail(emailAccountId, state.send.id);
    if (!email?.heldForUndo) continue;
    if (email.status !== "PENDING" && email.status !== "BLOCKED_AUTH") continue;
    held.push({ emailAccountId, id: state.send.id });
  }
  return held;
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

function isStarting(value: unknown) {
  return parseState(value)?.phase === "starting";
}

function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

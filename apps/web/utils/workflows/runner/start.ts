import prisma from "@/utils/prisma";
import type { Logger } from "@/utils/logger";
import { EngineHttpError, startWorkflowRun } from "@/utils/engine/client";
import type { StartWorkflowRunResponse } from "@/utils/engine/workflow-types";
import { runnerHooks } from "@/utils/workflows/runner/hooks";
import type { PersonContext } from "@/utils/workflows/runner/person";
import {
  type RunLease,
  releaseRunLease,
  takeRunLease,
  writeRun,
} from "@/utils/workflows/runner/store";
import {
  type ItemRef,
  runStateSchema,
  transition,
} from "@/utils/workflows/runner/state";

export type StartResult = "started" | "exists" | "not_started" | "retry";

// Own row first (only the one who created it goes on), then the engine call,
// then the run id into the row.
export async function startRun({
  person,
  workflowId,
  runKey,
  byHand,
  trigger,
  skip,
  now,
  logger,
}: {
  person: PersonContext;
  workflowId: string;
  runKey: string;
  byHand: boolean;
  trigger: ItemRef | null;
  skip?: string;
  now: Date;
  logger: Logger;
}): Promise<StartResult> {
  const created = await prisma.workflowRun.createMany({
    data: [
      {
        personId: person.personId,
        userId: person.userId,
        workflowId,
        runKey,
        byHand,
        triggerItemIds: trigger ? [trigger] : [],
        state: { phase: "starting", skip: skip ?? null },
        nextTryAt: now,
      },
    ],
    skipDuplicates: true,
  });
  if (!created.count) return "exists";
  await runnerHooks.after("own_row");

  const row = await prisma.workflowRun.findUniqueOrThrow({
    where: {
      personId_workflowId_runKey: {
        personId: person.personId,
        workflowId,
        runKey,
      },
    },
    select: { id: true },
  });
  const lease = await takeRunLease(row.id, now);
  if (!lease) return "retry";
  try {
    return await finishStart({ rowId: row.id, lease, person, now, logger });
  } finally {
    await releaseRunLease(lease);
  }
}

// Asks the engine to start (or to answer again for the same run_key) and
// records what it said. Used for a new row and for one found still starting.
export async function finishStart({
  rowId,
  lease,
  person,
  now,
  logger,
}: {
  rowId: string;
  lease: RunLease;
  person: PersonContext;
  now: Date;
  logger: Logger;
}): Promise<StartResult> {
  const row = await prisma.workflowRun.findUniqueOrThrow({
    where: { id: rowId },
  });
  const state = runStateSchema.parse(row.state);
  if (state.phase !== "starting") return "exists";
  const triggerRefs = row.triggerItemIds as ItemRef[];
  const trigger = triggerRefs[0] ?? null;
  const skipCode = state.skip;

  let answer: StartWorkflowRunResponse;
  try {
    answer = await startWorkflowRun(person.subject, row.workflowId, {
      run_key: row.runKey,
      app: "raven-elite",
      ...(row.byHand && { by_hand: true }),
    });
  } catch (error) {
    if (error instanceof EngineHttpError) {
      // The engine does not know the person or the workflow: nothing to run.
      if (error.status === 403 || error.status === 404) {
        await prisma.workflowRun.deleteMany({ where: { id: rowId } });
        return "not_started";
      }
      return "retry";
    }
    throw error;
  }
  await runnerHooks.after("start");

  const finish = async () => {
    await writeRun(lease, {
      state: {
        phase: "done",
        counts: { letters: 0, modelCalls: 0, answered: [] },
      },
      finishedAt: now,
    });
    return "not_started" as const;
  };

  const steps = answer.steps ?? answer.run?.steps;
  const runId = answer.run_id;
  if (answer.go && runId && steps) {
    return begin();
  }
  if (answer.repeated) {
    // After a crash between the engine call and our row: take the run over.
    if (!runId || answer.status === "uncertain" || !steps) return finish();
    if (answer.run?.finished) return finish();
    return begin();
  }
  // Off or waiting for a confirmation: the engine stored nothing.
  await prisma.workflowRun.deleteMany({ where: { id: rowId } });
  return "not_started";

  async function begin(): Promise<StartResult> {
    if (!runId || !steps) return finish();
    let next = transition(state, {
      type: "started",
      ctx: {
        steps,
        outgoingHash: answer.run?.outgoing_hash ?? null,
        trigger,
        items: trigger ? [trigger] : [],
      },
    });
    if (skipCode) next = transition(next, { type: "skip_all", code: skipCode });
    const written = await writeRun(lease, {
      state: next,
      engineRunId: runId,
      nextTryAt: now,
      tries: 0,
    });
    if (!written) logger.warn("Lost the lease while starting a run");
    return "started";
  }
}

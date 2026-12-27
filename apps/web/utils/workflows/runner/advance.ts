import prisma from "@/utils/prisma";
import { saveResult } from "@/utils/workflows/runner/saved-result";
import { createScopedLogger, type Logger } from "@/utils/logger";
import {
  EngineHttpError,
  readWorkflow,
  reportWorkflowRun,
} from "@/utils/engine/client";
import { z } from "zod";
import type {
  ReportWorkflowRunBody,
  Workflow,
} from "@/utils/engine/workflow-types";
import type { RunClock } from "@/utils/engine/run-clock";
import {
  LETTERS_PER_DAY,
  MODEL_CALLS_PER_DAY,
  LOOK_BACK_MS,
  RETRY_WAITS_MS,
} from "@/utils/workflows/runner/limits";
import { runnerHooks } from "@/utils/workflows/runner/hooks";
import { sendNotice, type NoticeKind } from "@/utils/workflows/runner/notice";
import {
  loadPerson,
  type PersonContext,
} from "@/utils/workflows/runner/person";
import {
  continueSend,
  fetchWorkflow,
  isAllowed,
  noticeFor,
  prepareLetter,
  refusedCode,
  type SendEnv,
  type SendSignal,
  stopSend,
} from "@/utils/workflows/runner/send";
import { finishStart } from "@/utils/workflows/runner/start";
import {
  type RunLease,
  countLast24Hours,
  readState,
  renewRunLease,
  writeRun,
} from "@/utils/workflows/runner/store";
import {
  type RunEvent,
  type SendProgress,
  type RunState,
  countLetter,
  letterLeft,
  transition,
} from "@/utils/workflows/runner/state";
import {
  OUTGOING_STEPS,
  runStep,
  type StepEnv,
  type StepResult,
} from "@/utils/workflows/runner/steps";

const logger = createScopedLogger("workflow-runner");

const MAX_ACTIONS_PER_ADVANCE = 100;
// A letter leaves 10 seconds after it is held: taking it back is tried at once,
// again after these waits, and the run is looked at again soon after that.
const GONE_QUICK_WAITS_MS = [300, 1500];
const GONE_FAST_TRIES = 2;
const GONE_FAST_WAIT_MS = 4000;

// Moves one open run forward as far as it can go now. It holds the lease; the
// lease is renewed before each action and checked at each write.
export async function advanceRun({
  rowId,
  lease,
  clock,
}: {
  rowId: string;
  lease: RunLease;
  clock: RunClock;
}) {
  const row = await prisma.workflowRun.findUnique({ where: { id: rowId } });
  if (!row || row.finishedAt) return;
  const log = logger.with({ runId: row.id });
  let state: RunState;
  try {
    state = readState(row);
  } catch {
    await endUnreadable({ row, lease, clock, log });
    return;
  }

  let tries = row.tries;
  let knownPerson: PersonContext | null = null;
  const persist = async (
    next: RunState,
    extra: { engineRunId?: string; nextTryAt?: Date; finishedAt?: Date } = {},
  ) => {
    // A new state is progress: the next trouble starts the waits again.
    if (next !== state) tries = 0;
    const ok = await writeRun(lease, { state: next, tries, ...extra });
    if (!ok) throw new LeaseLost();
    state = next;
  };

  try {
    const person = await loadPerson(row.personId);
    knownPerson = person;
    if (!person) {
      await endWithoutPerson({ row, state, lease, clock, log });
      return;
    }
    const daily = await countLast24Hours(row.personId, clock.now());
    let modelCallsLeft = Math.max(0, MODEL_CALLS_PER_DAY - daily.modelCalls);
    let lettersLeft = Math.max(0, LETTERS_PER_DAY - daily.letters);
    for (let action = 0; action < MAX_ACTIONS_PER_ADVANCE; action++) {
      if (clock.expired()) return;
      if (!(await renewRunLease(lease, clock.now()))) return;
      const now = clock.now();

      if (state.phase === "done") {
        await persist(state, { finishedAt: now });
        return;
      }
      if (state.phase === "starting") {
        const result = await finishStart({
          rowId,
          lease,
          person,
          now,
          logger: log,
        });
        if (result === "retry") throw new Temporary();
        if (result !== "started") return;
        const fresh = await prisma.workflowRun.findUniqueOrThrow({
          where: { id: rowId },
        });
        state = readState(fresh);
        continue;
      }
      const engineRunId = row.engineRunId ?? (await currentEngineRunId(rowId));
      if (!engineRunId) return;

      const env: SendEnv = {
        person,
        runRowId: row.id,
        engineRunId,
        logger: log,
        workflowId: row.workflowId,
        byHand: row.byHand,
        outgoingHash: state.ctx.outgoingHash,
        modelCallsLeft: () => modelCallsLeft,
        markStarted: async (stepId) => {
          if (state.phase !== "running") return;
          await persist(transition(state, { type: "step_started", stepId }));
        },
      };

      if (state.phase === "ending") {
        // A text nobody took is the result of the run; the key makes a repeat
        // after a crash save it once.
        if (state.ctx.pending) {
          const { pending } = state.ctx;
          let saved = true;
          try {
            await saveResult({
              person,
              engineRunId,
              stepId: pending.stepId,
              text: pending.text,
              subject: pending.subject,
              items: state.ctx.items,
            });
          } catch (error) {
            // The error text may carry the content, so only its name is logged.
            saved = false;
            log.error("Could not save the result of a step", {
              stepId: pending.stepId,
              errorName: error instanceof Error ? error.name : "unknown",
            });
          }
          await persist(
            transition(state, {
              type: "result_settled",
              stepId: pending.stepId,
              saved,
            }),
          );
        }
        const delivered = await deliver({
          state,
          person,
          engineRunId,
          finished: true,
        });
        if (!delivered) throw new Temporary();
        await persist(transition(state, { type: "reports_delivered" }), {
          finishedAt: now,
        });
        return;
      }

      // Not allowed any more: stop before anything is sent.
      const workflow = await fetchWorkflow(env);
      const stop = stopReason(workflow, state, row.byHand);
      if (stop) {
        const ended = await stopRun({ stop, state, env, now, log, persist });
        if (ended === "finished") return;
        continue;
      }

      if (state.phase === "sending") {
        const step = state.ctx.steps[state.ctx.cursor];
        const signal = await continueSend({
          step,
          send: state.send,
          ctx: state.ctx,
          env,
          now,
        });
        const outcome = await applySignal({
          signal,
          state,
          env,
          persist,
          workflow,
        });
        if (outcome === "wait") return;
        if (outcome === "finished") return;
        tries = 0;
        continue;
      }

      // Phase running: the step the cursor points to.
      const step = state.ctx.steps[state.ctx.cursor];
      if (!step) {
        await persist(
          transition(state, { type: "end", code: null, notice: null }),
        );
        continue;
      }

      if (OUTGOING_STEPS.has(step.do)) {
        if (lettersLeft <= 0) {
          await sendNotice({
            userId: person.userId,
            workflowName: workflow === "gone" ? "Workflow" : workflow.name,
            kind: "daily_limit",
            key: `${person.personId}:${now.toISOString().slice(0, 10)}`,
            logger: log,
          });
          await persist(
            applyStepResult(state, {
              report: { status: "skipped", code: "daily_limit" },
              ends: true,
            }),
          );
          await deliverSoft({ state, person, engineRunId, persist });
          continue;
        }
        const prepared = await prepareLetter({ step, ctx: state.ctx, env });
        if (!prepared.ok) {
          await persist(applyStepResult(state, prepared.result));
          await deliverSoft({ state, person, engineRunId, persist });
          tries = 0;
          continue;
        }
        modelCallsLeft -= prepared.modelCalls;
        lettersLeft -= 1;
        const withCalls: RunState = {
          ...state,
          ctx: {
            ...state.ctx,
            modelCalls: state.ctx.modelCalls + prepared.modelCalls,
          },
        };
        await persist(
          transition(withCalls, {
            type: "send_saved",
            send: {
              stepId: step.id,
              id: prepared.id,
              letter: prepared.letter,
              written: prepared.written,
              savedAt: now.toISOString(),
            },
          }),
        );
        await runnerHooks.after("letter_saved");
        continue;
      }

      const result = await runStep({
        step,
        ctx: state.ctx,
        env: env as StepEnv,
      });
      modelCallsLeft -= result.modelCalls ?? 0;
      await persist(applyStepResult(state, result));
      await deliverSoft({ state, person, engineRunId, persist });
      tries = 0;
    }
  } catch (error) {
    if (error instanceof LeaseLost) return;
    tries += 1;
    log.warn("A workflow run step failed for now", {
      tries,
      errorName: error instanceof Error ? error.name : "unknown",
    });
    await settleAfterTrouble({
      row,
      state,
      tries,
      lease,
      person: knownPerson,
      clock,
      log,
      persist,
    }).catch(() => {
      log.warn("The state of a run could not be written, the lease decides");
    });
  }
}

class LeaseLost extends Error {}
class Temporary extends Error {}

function applyStepResult(state: RunState, result: StepResult): RunState {
  const { ends, ...outcome } = result;
  const next = transition(state, { type: "step_done", outcome });
  return ends && next.phase === "running"
    ? transition(next, { type: "end", code: null, notice: null })
    : next;
}

type Stop = {
  code: string;
  // The step the code belongs to, when it is not the one the run is at.
  stepId?: string;
  deleted: boolean;
  notice?: { kind: NoticeKind; key: string };
};

// Part E1: the workflow no longer allows this run.
function stopReason(
  workflow: Workflow | "gone",
  state: RunState,
  byHand: boolean,
): Stop | null {
  if (state.phase !== "running" && state.phase !== "sending") return null;
  if (workflow === "gone") return { code: "deleted", deleted: true };
  const outgoing = state.ctx.steps.some((s) => OUTGOING_STEPS.has(s.do));
  const env = { byHand, outgoingHash: state.ctx.outgoingHash };
  const allowed = outgoing
    ? isAllowed(workflow, env)
    : workflow.state !== "off" || byHand;
  if (allowed) return null;
  // The OK is for sending, so it is the first sending step that waits for it.
  const sending = state.ctx.steps
    .slice(state.ctx.cursor)
    .find((s) => OUTGOING_STEPS.has(s.do));
  return {
    code: outgoing ? refusedCode(workflow, env) : "switched_off",
    stepId: outgoing ? sending?.id : undefined,
    deleted: false,
    notice: noticeFor(workflow, env),
  };
}

async function stopRun({
  stop,
  state,
  env,
  now,
  log,
  persist,
}: {
  stop: Stop;
  state: RunState;
  env: SendEnv;
  now: Date;
  log: Logger;
  persist: (next: RunState, extra?: { finishedAt?: Date }) => Promise<void>;
}): Promise<"continue" | "finished"> {
  if (stop.notice) {
    await sendNotice({
      userId: env.person.userId,
      workflowName: "Workflow",
      ...stop.notice,
      logger: log,
    });
  }
  if (state.phase === "sending") {
    const signal = await stopSend({
      send: state.send,
      env,
      code: stop.code,
      now,
    });
    if (signal.kind === "settled") {
      if (signal.notice) {
        await sendNotice({
          userId: env.person.userId,
          workflowName: "Workflow",
          ...signal.notice,
          logger: log,
        });
      }
      if (stop.deleted) {
        const counted = countLetter(state.ctx, state.send, signal.report);
        await persist(
          {
            phase: "done",
            counts: {
              letters: counted.letters,
              modelCalls: counted.modelCalls,
              answered: counted.answered,
            },
          },
          { finishedAt: now },
        );
        return "finished";
      }
      await persist(
        transition(state, {
          type: "send_settled",
          report: signal.report,
          ends: true,
          notice: null,
        }),
      );
      return "continue";
    }
    // Too late to take back: the letter decides at the next look.
    return signal.kind === "wait" ? "finished" : "continue";
  }
  if (state.phase !== "running") return "continue";
  if (stop.deleted) {
    await persist(
      {
        phase: "done",
        counts: {
          letters: state.ctx.letters,
          modelCalls: state.ctx.modelCalls,
          answered: state.ctx.answered,
        },
      },
      { finishedAt: now },
    );
    return "finished";
  }
  await persist(
    transition(state, {
      type: "end",
      code: stop.code,
      stepId: stop.stepId,
      notice: null,
    }),
  );
  return "continue";
}

async function applySignal({
  signal,
  state,
  env,
  persist,
  workflow,
}: {
  signal: SendSignal;
  state: RunState;
  env: SendEnv;
  persist: (
    next: RunState,
    extra?: { nextTryAt?: Date; finishedAt?: Date },
  ) => Promise<void>;
  workflow: Workflow | "gone";
}): Promise<"continue" | "wait" | "finished"> {
  if (state.phase !== "sending") return "continue";
  if (signal.kind === "stage") {
    await persist(
      transition(state, {
        type: "send_stage",
        stage: signal.stage,
        waitUntil: signal.waitUntil ? signal.waitUntil.toISOString() : null,
      }),
    );
    return "continue";
  }
  if (signal.kind === "wait") {
    await persist(state, { nextTryAt: signal.until });
    return "wait";
  }
  if (signal.notice) {
    await sendNotice({
      userId: env.person.userId,
      workflowName: workflow === "gone" ? "Workflow" : workflow.name,
      ...signal.notice,
      logger: env.logger,
    });
  }
  if (signal.deleted) {
    await persist(
      {
        phase: "done",
        counts: {
          letters: state.ctx.letters,
          modelCalls: state.ctx.modelCalls,
          answered: state.ctx.answered,
        },
      },
      { finishedAt: new Date() },
    );
    return "finished";
  }
  await persist(
    transition(state, {
      type: "send_settled",
      report: signal.report,
      ends: signal.ends,
      notice: null,
    }),
  );
  return "continue";
}

// Reports that are still to be taken. A deleted workflow or a step the engine
// already has is as good as delivered; anything else is tried again later.
async function deliver({
  state,
  person,
  engineRunId,
  finished,
}: {
  state: RunState;
  person: PersonContext;
  engineRunId: string;
  finished: boolean;
}): Promise<boolean> {
  if (
    state.phase !== "running" &&
    state.phase !== "ending" &&
    state.phase !== "sending"
  ) {
    return true;
  }
  const pending = state.ctx.reports
    .filter((r) => !r.delivered)
    .map(({ delivered: _delivered, ...report }) => report);
  if (!pending.length && !finished) return true;
  const send = (body: ReportWorkflowRunBody) =>
    reportWorkflowRun(person.subject, engineRunId, body);
  try {
    await send({ steps: pending, ...(finished && { finished: true }) });
  } catch (error) {
    if (!isNotTaken(error)) return false;
    // A step the engine already holds cannot be changed and one refusal spoils
    // the whole body: the reports go one by one, then the end of the run.
    for (const report of pending) {
      try {
        await send({ steps: [report] });
      } catch (single) {
        if (!isNotTaken(single)) return false;
      }
    }
    if (finished) {
      try {
        await send({ steps: [], finished: true });
      } catch (last) {
        if (!isNotTaken(last)) return false;
      }
    }
  }
  await runnerHooks.after("report");
  return true;
}

// 404: the workflow and its runs are deleted. 409: the engine holds that
// already and cannot take it again.
function isNotTaken(error: unknown) {
  return (
    error instanceof EngineHttpError &&
    (error.status === 404 || error.status === 409)
  );
}

// After a step: hand the engine what is new, without ever failing the run.
async function deliverSoft({
  state,
  person,
  engineRunId,
  persist,
}: {
  state: RunState;
  person: PersonContext;
  engineRunId: string;
  persist: (next: RunState) => Promise<void>;
}) {
  if (state.phase !== "running") return;
  if (state.ctx.reports.every((r) => r.delivered)) return;
  const taken = await deliver({
    state,
    person,
    engineRunId,
    finished: false,
  });
  if (taken) await persist(transition(state, { type: "reports_sent" }));
}

async function currentEngineRunId(rowId: string) {
  const row = await prisma.workflowRun.findUnique({
    where: { id: rowId },
    select: { engineRunId: true },
  });
  return row?.engineRunId ?? null;
}

// Temporary trouble: tried again after 5, 15 and 60 minutes, then given up.
async function settleAfterTrouble({
  row,
  state,
  tries,
  lease,
  person,
  clock,
  log,
  persist,
}: {
  row: {
    id: string;
    personId: string;
    workflowId: string;
    byHand: boolean;
    createdAt: Date;
  };
  state: RunState;
  tries: number;
  lease: RunLease;
  person: PersonContext | null;
  clock: RunClock;
  log: Logger;
  persist: (
    next: RunState,
    extra?: { nextTryAt?: Date; finishedAt?: Date },
  ) => Promise<void>;
}) {
  const now = clock.now();
  const wait = RETRY_WAITS_MS[tries - 1];
  if (wait !== undefined) {
    await writeRun(lease, { tries, nextTryAt: new Date(now.getTime() + wait) });
    return;
  }
  if (!person) {
    // The person could not be read (not: is gone): the run stays open and is
    // tried every hour for a day, then closed with its letter taken back.
    if (now.getTime() - row.createdAt.getTime() < LOOK_BACK_MS) {
      await writeRun(lease, {
        tries,
        nextTryAt: new Date(now.getTime() + RETRY_WAITS_MS[2]),
      });
      return;
    }
    await endWithoutPerson({
      row: { ...row, tries },
      state,
      lease,
      clock,
      log,
    });
    return;
  }
  if (state.phase === "starting" || state.phase === "ending") {
    // Nothing was started yet, or only the last reports are missing: tried
    // every hour for a day, then closed.
    if (now.getTime() - row.createdAt.getTime() < LOOK_BACK_MS) {
      await writeRun(lease, {
        tries,
        nextTryAt: new Date(now.getTime() + RETRY_WAITS_MS[2]),
      });
      return;
    }
    await writeRun(lease, {
      state: {
        phase: "done",
        counts:
          state.phase === "ending"
            ? {
                letters: state.ctx.letters,
                modelCalls: state.ctx.modelCalls,
                answered: state.ctx.answered,
              }
            : { letters: 0, modelCalls: 0, answered: [] },
      },
      finishedAt: now,
    });
    await sendNotice({
      userId: person.userId,
      workflowName: "Workflow",
      kind: "gave_up",
      key: row.id,
      logger: log,
    });
    return;
  }
  try {
    if (state.phase === "sending") {
      const env = minimalEnv(person, row, log, state);
      const signal = await stopSend({
        send: state.send,
        env,
        code: "gave_up",
        status: "failed",
        now,
      });
      if (signal.kind === "settled" && signal.notice) {
        await sendNotice({
          userId: person.userId,
          workflowName: "Workflow",
          ...signal.notice,
          logger: log,
        });
      }
      if (signal.kind === "settled" && !signal.deleted) {
        await persist(
          transition(state, {
            type: "send_settled",
            report: signal.report,
            ends: true,
            notice: null,
          }),
        );
      } else if (signal.kind === "wait") {
        await writeRun(lease, { nextTryAt: signal.until });
        return;
      }
    } else if (state.phase === "running") {
      const step = state.ctx.steps[state.ctx.cursor];
      const failed = step
        ? transition(state, {
            type: "step_done",
            outcome: { report: { status: "failed", code: "gave_up" } },
          })
        : state;
      await persist(
        failed.phase === "running"
          ? transition(failed, { type: "end", code: null, notice: null })
          : failed,
      );
    }
    await sendNotice({
      userId: person.userId,
      workflowName: "Workflow",
      kind: "gave_up",
      key: row.id,
      logger: log,
    });
  } catch {
    // The lease went to another pass or the engine is silent: the next try decides.
    await writeRun(lease, {
      tries,
      nextTryAt: new Date(now.getTime() + RETRY_WAITS_MS[2]),
    });
  }
}

function minimalEnv(
  person: PersonContext,
  row: { id: string; workflowId: string; byHand: boolean },
  log: Logger,
  state: RunState,
): SendEnv {
  return {
    person,
    runRowId: row.id,
    engineRunId: "",
    logger: log,
    workflowId: row.workflowId,
    byHand: row.byHand,
    outgoingHash:
      state.phase === "starting" || state.phase === "done"
        ? null
        : state.ctx.outgoingHash,
    modelCallsLeft: () => 0,
    markStarted: async () => undefined,
  };
}

// The person is gone (retired, user left): a waiting letter is taken back and
// the run ends. Nothing can be reported to an engine that no longer knows them.
// The run ends only when no letter of it can leave any more; until then it is
// tried again, the first times fast because the letter leaves after 10 seconds.
async function endWithoutPerson({
  row,
  state,
  lease,
  clock,
  log,
}: {
  row: RunRow;
  state: RunState;
  lease: RunLease;
  clock: RunClock;
  log: Logger;
}) {
  const now = clock.now();
  let counted = state;
  if (state.phase === "sending") {
    const taken = await takeBackWithoutPerson({
      row,
      send: state.send,
      log,
    });
    if (await retryTakeBack({ row, until: taken.until, lease, now })) return;
    // A letter that left (or may have) is part of the counts.
    counted = {
      ...state,
      ctx: countLetter(state.ctx, state.send, taken.report),
    };
  }
  await writeRun(lease, {
    state: { phase: "done", counts: countsOf(counted) },
    finishedAt: now,
  });
}

// A state that can't be read: a letter it may hold is taken back first, then
// the run ends with gave_up and the person is told. A letter that left is
// still counted and reported, as far as the state can be read.
async function endUnreadable({
  row,
  lease,
  clock,
  log,
}: {
  row: RunRow & { state: unknown; engineRunId: string | null };
  lease: RunLease;
  clock: RunClock;
  log: Logger;
}) {
  const now = clock.now();
  const loose = looseState(row.state);
  let counts = loose.counts;
  const known = new Map<string, NonNullable<SettledReport>>();
  if (loose.send) {
    const taken = await takeBackWithoutPerson({
      row,
      send: loose.send,
      log,
    });
    if (await retryTakeBack({ row, until: taken.until, lease, now })) return;
    if (taken.report) known.set(loose.send.stepId, taken.report);
    if (letterLeft(taken.report)) {
      const key = loose.send.letter.conversationKey;
      counts = {
        ...counts,
        letters: counts.letters + 1,
        answered: key ? [...counts.answered, key] : counts.answered,
      };
    }
  }
  const person = await loadPerson(row.personId).catch(() => null);
  const closed = await writeRun(lease, {
    state: { phase: "done", counts },
    finishedAt: now,
  });
  if (!closed || !person) return;
  await reportEndedRun({ row, person, known });
  await sendNotice({
    userId: person.userId,
    workflowName: "Workflow",
    kind: "gave_up",
    key: row.id,
    logger: log,
  });
}

// Best effort: the engine learns that nothing of the run was done.
async function reportEndedRun({
  row,
  person,
  known,
}: {
  row: { workflowId: string; engineRunId: string | null };
  person: PersonContext;
  known: Map<string, NonNullable<SettledReport>>;
}) {
  if (!row.engineRunId) return;
  try {
    const workflow = await readWorkflow(person.subject, row.workflowId);
    // A step the engine holds already is refused, and one refusal spoils the
    // whole body: the steps go one by one, then the end of the run.
    for (const step of workflow.steps) {
      await reportWorkflowRun(person.subject, row.engineRunId, {
        steps: [reportOf(step.id, known.get(step.id))],
      }).catch(() => undefined);
    }
    await reportWorkflowRun(person.subject, row.engineRunId, {
      steps: [],
      finished: true,
    });
  } catch {
    // The engine does not know the run any more, or does not answer.
  }
}

function reportOf(id: string, report: SettledReport | undefined) {
  if (!report) {
    return { id, status: "skipped" as const, code: "not_reached" };
  }
  return {
    id,
    status: report.status,
    ...(report.code && { code: report.code }),
  };
}

const looseSchema = z
  .object({
    ctx: z
      .object({
        letters: z.number().default(0),
        modelCalls: z.number().default(0),
        answered: z.array(z.string()).default([]),
      })
      .passthrough()
      .optional(),
    counts: z
      .object({
        letters: z.number().default(0),
        modelCalls: z.number().default(0),
        answered: z.array(z.string()).default([]),
      })
      .optional(),
    send: z
      .object({
        stepId: z.string(),
        id: z.string(),
        letter: z
          .object({
            emailAccountId: z.string(),
            provider: z.string().optional(),
          })
          .passthrough(),
      })
      .passthrough()
      .optional(),
  })
  .passthrough();

// What can be told of a state that does not parse: the counts it had and the
// letter it may hold.
function looseState(state: unknown) {
  const parsed = looseSchema.safeParse(state);
  const none = { letters: 0, modelCalls: 0, answered: [] as string[] };
  if (!parsed.success) return { counts: none, send: null };
  const { ctx, counts, send } = parsed.data;
  return {
    counts: counts ?? ctx ?? none,
    send: send
      ? ({
          ...send,
          letter: { provider: "google", ...send.letter },
        } as unknown as SendProgress)
      : null,
  };
}

// True when the run stays open because the letter can still leave.
async function retryTakeBack({
  row,
  until,
  lease,
  now,
}: {
  row: RunRow;
  until: Date | null;
  lease: RunLease;
  now: Date;
}) {
  const overdue = now.getTime() - row.createdAt.getTime() >= LOOK_BACK_MS;
  if (!until || overdue) return false;
  const tries = row.tries + 1;
  const fallback =
    tries <= GONE_FAST_TRIES
      ? GONE_FAST_WAIT_MS
      : RETRY_WAITS_MS[Math.min(tries - GONE_FAST_TRIES - 1, 2)];
  const at = Math.max(until.getTime(), now.getTime() + fallback);
  await writeRun(lease, { tries, nextTryAt: new Date(at) });
  return true;
}

type SettledReport = Extract<SendSignal, { kind: "settled" }>["report"];

type RunRow = {
  id: string;
  personId: string;
  workflowId: string;
  byHand: boolean;
  createdAt: Date;
  tries: number;
};

// Null when the letter can no longer leave; otherwise when to look again.
async function takeBackWithoutPerson({
  row,
  send,
  log,
}: {
  row: RunRow;
  send: SendProgress;
  log: Logger;
}): Promise<{ until: Date | null; report: SettledReport }> {
  const env = {
    person: { mailboxes: [] },
    runRowId: row.id,
    engineRunId: "",
    logger: log,
    workflowId: row.workflowId,
    byHand: row.byHand,
    outgoingHash: null,
    modelCallsLeft: () => 0,
    markStarted: async () => undefined,
  } as unknown as SendEnv;
  for (let attempt = 0; attempt <= GONE_QUICK_WAITS_MS.length; attempt++) {
    if (attempt > 0) await sleep(GONE_QUICK_WAITS_MS[attempt - 1]);
    try {
      const signal = await stopSend({
        send,
        env,
        code: "gave_up",
        status: "failed",
        now: new Date(),
      });
      if (signal.kind === "wait") return { until: signal.until, report: null };
      return {
        until: null,
        report: signal.kind === "settled" ? signal.report : null,
      };
    } catch {
      log.warn("Could not take back a waiting letter, trying again");
    }
  }
  return { until: new Date(Date.now() + GONE_FAST_WAIT_MS), report: null };
}

function countsOf(state: RunState) {
  if (state.phase === "starting" || state.phase === "done") {
    return state.phase === "done"
      ? state.counts
      : { letters: 0, modelCalls: 0, answered: [] };
  }
  return {
    letters: state.ctx.letters,
    modelCalls: state.ctx.modelCalls,
    answered: state.ctx.answered,
  };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export type { RunEvent };

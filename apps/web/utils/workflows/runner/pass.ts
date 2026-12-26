import { z } from "zod";
import prisma from "@/utils/prisma";
import type { Logger } from "@/utils/logger";
import { getEngineConfig } from "@/utils/engine/config";
import { EngineHttpError, listWorkflows } from "@/utils/engine/client";
import { createRunClock, type RunClock } from "@/utils/engine/run-clock";
import type { Workflow } from "@/utils/engine/workflow-types";
import { advanceRun } from "@/utils/workflows/runner/advance";
import {
  FINISHED_KEPT_MS,
  ITEMS_PER_FIND,
  LEASE_MS,
  LOOK_BACK_MS,
  PEOPLE_AT_ONCE,
  RETRY_WAITS_MS,
  RUN_BUDGET_MS,
  RUNS_AT_ONCE,
  RUNS_PER_DAY,
} from "@/utils/workflows/runner/limits";
import { findNewItems } from "@/utils/workflows/runner/new-item";
import { sendNotice } from "@/utils/workflows/runner/notice";
import {
  loadPerson,
  type PersonContext,
} from "@/utils/workflows/runner/person";
import { findDueTime } from "@/utils/workflows/runner/schedule";
import { startRun } from "@/utils/workflows/runner/start";
import {
  countLast24Hours,
  type RunLease,
  releaseRunLease,
  takeRunLease,
} from "@/utils/workflows/runner/store";

type PassSummary = {
  people: number;
  started: number;
  advanced: number;
  failed: number;
};

const sinceSchema = z.record(z.string(), z.string());

// One minute of the workflow runner: look at every person's workflows and start
// what is due, then move the open runs forward. Several passes may run at once;
// a lease on each person and on each run keeps them apart.
export async function runWorkflowPass({
  now = new Date(),
  logger,
  budgetMs = RUN_BUDGET_MS,
}: {
  now?: Date;
  logger: Logger;
  budgetMs?: number;
}): Promise<PassSummary> {
  const summary: PassSummary = {
    people: 0,
    started: 0,
    advanced: 0,
    failed: 0,
  };
  if (!getEngineConfig()) return summary;

  // The runs that are open keep the last third of the time for themselves.
  const began = Date.now();
  const elapsed = () => Date.now() - began;
  const clock = createRunClock(now, elapsed, budgetMs);
  const lookClock = createRunClock(
    now,
    elapsed,
    Math.floor((budgetMs * 2) / 3),
  );

  await prisma.workflowRun.deleteMany({
    where: { finishedAt: { lt: new Date(now.getTime() - FINISHED_KEPT_MS) } },
  });

  const people = await peopleToLook();
  await inGroups(people, PEOPLE_AT_ONCE, lookClock, async (person) => {
    try {
      const result = await lookAtPerson({
        ...person,
        clock: lookClock,
        logger,
      });
      if (!result) return;
      summary.people += 1;
      summary.started += result.started;
      if (result.failed) summary.failed += 1;
    } catch (error) {
      summary.failed += 1;
      logger.warn("A workflow pass failed for one person", {
        personId: person.id,
        errorName: errorName(error),
      });
    }
  });

  const runs = await openRunsToAdvance(clock.now());
  await inGroups(runs, RUNS_AT_ONCE, clock, async (run) => {
    let lease: RunLease | null = null;
    try {
      lease = await takeRunLease(run.id, clock.now());
      if (!lease) return;
      await advanceRun({ rowId: run.id, lease, clock });
      summary.advanced += 1;
    } catch (error) {
      summary.failed += 1;
      logger.warn("A workflow run failed for now", {
        runId: run.id,
        errorName: errorName(error),
      });
      if (!lease) await later(run.id, clock.now());
    } finally {
      if (lease) await releaseRunLease(lease).catch(() => undefined);
    }
  });

  logger.info("Workflow pass done", { ...summary });
  return summary;
}

// A run whose lease could not be taken because of trouble does not stay first
// for its person: its next try moves back like after any other trouble.
async function later(runId: string, now: Date) {
  await prisma.workflowRun
    .updateMany({
      where: {
        id: runId,
        finishedAt: null,
        OR: [{ leaseUntil: null }, { leaseUntil: { lt: now } }],
      },
      data: { nextTryAt: new Date(now.getTime() + RETRY_WAITS_MS[0]) },
    })
    .catch(() => undefined);
}

// People that are not behind a lease of their own pass, least recently looked at first.
async function peopleToLook() {
  const people = await prisma.enginePerson.findMany({
    where: { retiredAt: null },
    select: { id: true, userId: true },
  });
  if (!people.length) return [];
  const passes = await prisma.workflowPass.findMany({
    where: { personId: { in: people.map((p) => p.id) } },
    select: { personId: true, checkedAt: true },
  });
  const checked = new Map(
    passes.map((p) => [p.personId, p.checkedAt.getTime()]),
  );
  return people.sort(
    (a, b) => (checked.get(a.id) ?? 0) - (checked.get(b.id) ?? 0),
  );
}

async function lookAtPerson({
  id: personId,
  clock,
  logger,
}: {
  id: string;
  clock: RunClock;
  logger: Logger;
}): Promise<{ started: number; failed: boolean } | null> {
  const first = await prisma.workflowPass.createMany({
    data: [{ personId, checkedAt: clock.now(), since: {} }],
    skipDuplicates: true,
  });
  const leaseUntil = new Date(clock.now().getTime() + LEASE_MS);
  const taken = await prisma.workflowPass.updateMany({
    where: {
      personId,
      OR: [{ leaseUntil: null }, { leaseUntil: { lt: clock.now() } }],
    },
    data: { leaseUntil },
  });
  if (!taken.count) return null;

  const ours = { personId, leaseUntil };
  try {
    const row = await prisma.workflowPass.findUniqueOrThrow({
      where: { personId },
    });
    const from = row.lookFrom ?? row.checkedAt;
    const person = await loadPerson(personId);
    if (!person) {
      await markChecked(ours, clock.now());
      return { started: 0, failed: false };
    }

    let list: Workflow[];
    try {
      list = (await listWorkflows(person.subject)).workflows;
    } catch (error) {
      // No workflows for this person: nothing to look at. The place of an
      // earlier failed look stays, so mail that arrived then is found later.
      if (error instanceof EngineHttpError && error.status === 403) {
        const checkedAt = clock.now();
        await prisma.workflowPass.updateMany({
          where: ours,
          data: {
            checkedAt,
            lookFrom: row.lookFrom
              ? movedCheckedAt({
                  now: checkedAt,
                  held: from,
                  previous: from,
                })
              : null,
          },
        });
        return { started: 0, failed: false };
      }
      logger.warn("Could not list workflows", {
        personId,
        status: error instanceof EngineHttpError ? error.status : undefined,
      });
      // Moves on in the order, but what arrives meanwhile is looked for next time.
      const failedAt = clock.now();
      await prisma.workflowPass.updateMany({
        where: ours,
        data: {
          checkedAt: failedAt,
          lookFrom: movedCheckedAt({
            now: failedAt,
            held: from,
            previous: from,
          }),
        },
      });
      return { started: 0, failed: true };
    }

    const now = clock.now();
    const seen = readSince(row.since);
    const since = nextSince(seen, list, now);

    let started = 0;
    let failed = false;
    let holdAt: Date | null = null;
    if (!first.count) {
      const daily = await countLast24Hours(personId, now);
      let runsLeft = Math.max(0, RUNS_PER_DAY - daily.runs);
      const ctx = { person, row: from, seen, now, logger };

      for (const workflow of list) {
        if (clock.expired()) {
          // Not looked at: the next pass starts from the same time.
          holdAt = from;
          break;
        }
        await noticeIfNeeded({ workflow, seen, person, logger });
        if (workflow.state !== "ready" || !seen[workflow.id]) continue;
        try {
          const outcome = await startDue({ ...ctx, workflow, runsLeft });
          runsLeft = outcome.runsLeft;
          started += outcome.started;
          holdAt = earliest(holdAt, outcome.holdAt);
          if (outcome.limitHit) {
            await sendNotice({
              userId: person.userId,
              workflowName: workflow.name,
              kind: "daily_limit",
              key: `${personId}:${workflow.id}:${now.toISOString().slice(0, 10)}`,
              logger,
            });
          }
        } catch (error) {
          failed = true;
          holdAt = earliest(holdAt, from);
          logger.warn("Could not start workflows", {
            personId,
            workflowId: workflow.id,
            errorName: errorName(error),
          });
        }
      }
    }

    const checkedAt = movedCheckedAt({
      now,
      held: holdAt,
      previous: from,
    });
    await prisma.workflowPass.updateMany({
      where: ours,
      data: { checkedAt, since, lookFrom: null },
    });
    return { started, failed };
  } finally {
    await prisma.workflowPass.updateMany({
      where: ours,
      data: { leaseUntil: null },
    });
  }
}

async function markChecked(
  ours: { personId: string; leaseUntil: Date },
  checkedAt: Date,
) {
  await prisma.workflowPass.updateMany({
    where: ours,
    data: { checkedAt, lookFrom: null },
  });
}

async function startDue({
  workflow,
  person,
  row,
  seen,
  now,
  runsLeft,
  logger,
}: {
  workflow: Workflow;
  person: PersonContext;
  row: Date;
  seen: Record<string, string>;
  now: Date;
  runsLeft: number;
  logger: Logger;
}) {
  const result = {
    started: 0,
    runsLeft,
    holdAt: null as Date | null,
    limitHit: false,
  };
  const since = new Date(seen[workflow.id]);
  const trigger = workflow.trigger;

  if (trigger.type === "schedule") {
    const due = findDueTime({ trigger, checkedAt: row, since, now });
    if (!due) return result;
    const limited = result.runsLeft <= 0;
    const outcome = await startRun({
      person,
      workflowId: workflow.id,
      runKey: due.runKey,
      byHand: false,
      trigger: null,
      skip: limited ? "daily_limit" : due.tooLate ? "too_late" : undefined,
      now,
      logger,
    });
    if (outcome === "started") result.started += 1;
    if (outcome !== "exists") result.runsLeft -= 1;
    result.limitHit = limited && outcome !== "exists";
    return result;
  }

  if (trigger.type !== "new_item") return result;
  const hits = await findNewItems({
    userId: person.userId,
    match: trigger.match,
    since: new Date(Math.max(since.getTime(), row.getTime())),
    now,
    context: person.filter,
  });
  for (const [index, hit] of hits.entries()) {
    if (index >= ITEMS_PER_FIND || result.runsLeft <= 0) {
      // Waits for room: looked for again until it is 24 hours old.
      result.holdAt = new Date(hit.at.getTime() - 1);
      // Only the limit of runs a day is told; more than 20 in one look just waits.
      result.limitHit = result.runsLeft <= 0;
      break;
    }
    const outcome = await startRun({
      person,
      workflowId: workflow.id,
      runKey: hit.runKey,
      byHand: false,
      trigger: hit.item,
      now,
      logger,
    });
    if (outcome === "started") result.started += 1;
    if (outcome !== "exists") result.runsLeft -= 1;
  }
  return result;
}

// A workflow that ran before and now needs its OK again: one notice per hash.
async function noticeIfNeeded({
  workflow,
  seen,
  person,
  logger,
}: {
  workflow: Workflow;
  seen: Record<string, string>;
  person: PersonContext;
  logger: Logger;
}) {
  if (workflow.state !== "needs_confirmation" || !workflow.outgoing) return;
  if (!seen[workflow.id]) return;
  await sendNotice({
    userId: person.userId,
    workflowName: workflow.name,
    kind: "needs_confirmation",
    key: workflow.outgoing_hash ?? workflow.id,
    logger,
  });
}

// A workflow is first seen ready now; it stays on the list while it waits for
// an OK, and goes off it when it is off or gone, so a later time never counts.
function nextSince(seen: Record<string, string>, list: Workflow[], now: Date) {
  const next: Record<string, string> = {};
  for (const workflow of list) {
    if (workflow.state === "off") continue;
    if (seen[workflow.id]) next[workflow.id] = seen[workflow.id];
    else if (workflow.state === "ready") next[workflow.id] = now.toISOString();
  }
  return next;
}

function movedCheckedAt({
  now,
  held,
  previous,
}: {
  now: Date;
  held: Date | null;
  previous: Date;
}) {
  if (!held) return now;
  const floor = now.getTime() - LOOK_BACK_MS;
  return new Date(
    Math.max(
      Math.min(now.getTime(), held.getTime()),
      floor,
      previous.getTime(),
    ),
  );
}

function earliest(a: Date | null, b: Date | null) {
  if (!a) return b;
  if (!b) return a;
  return a.getTime() <= b.getTime() ? a : b;
}

function readSince(value: unknown) {
  const parsed = sinceSchema.safeParse(value);
  return parsed.success ? parsed.data : {};
}

// Open runs that are due, and those of people who left, one per person.
async function openRunsToAdvance(now: Date) {
  const open = await prisma.workflowRun.findMany({
    where: { finishedAt: null },
    select: { id: true, personId: true, nextTryAt: true },
    orderBy: { nextTryAt: "asc" },
    take: 1000,
  });
  if (!open.length) return [];
  const active = await prisma.enginePerson.findMany({
    where: {
      id: { in: [...new Set(open.map((r) => r.personId))] },
      retiredAt: null,
    },
    select: { id: true },
  });
  const activeIds = new Set(active.map((p) => p.id));
  const onePerPerson = new Map<string, { id: string }>();
  for (const run of open) {
    const due =
      run.nextTryAt.getTime() <= now.getTime() || !activeIds.has(run.personId);
    if (due && !onePerPerson.has(run.personId))
      onePerPerson.set(run.personId, run);
  }
  return [...onePerPerson.values()];
}

async function inGroups<T>(
  items: T[],
  size: number,
  clock: RunClock,
  work: (item: T) => Promise<void>,
) {
  for (let i = 0; i < items.length; i += size) {
    if (clock.expired()) return;
    await Promise.all(items.slice(i, i + size).map(work));
  }
}

function errorName(error: unknown) {
  return error instanceof Error ? error.name : "unknown";
}

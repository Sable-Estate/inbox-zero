import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import prisma from "@/utils/prisma";
import { LEASE_MS } from "@/utils/workflows/runner/limits";
import {
  countLast24Hours,
  readState,
  releaseRunLease,
  renewRunLease,
  takeRunLease,
  writeRun,
} from "@/utils/workflows/runner/store";
import type { RunState } from "@/utils/workflows/runner/state";

const suffix = Math.random().toString(36).slice(2, 8);
const userId = `wfstore-user-${suffix}`;
const otherUserId = `wfstore-other-${suffix}`;
const personId = `wfstore-person-${suffix}`;
const otherPersonId = `wfstore-person2-${suffix}`;
const now = new Date("2026-12-26T10:00:00.000Z");

const starting: RunState = { phase: "starting", skip: null };

describe.skipIf(!process.env.RUN_DB_TESTS)("Workflow run store", () => {
  beforeAll(async () => {
    for (const [id, email] of [
      [userId, `${userId}@example.invalid`],
      [otherUserId, `${otherUserId}@example.invalid`],
    ]) {
      await prisma.user.create({ data: { id, email } });
    }
  });

  beforeEach(async () => {
    await prisma.workflowRun.deleteMany({
      where: { userId: { in: [userId, otherUserId] } },
    });
  });

  afterAll(async () => {
    await prisma.user.deleteMany({
      where: { id: { in: [userId, otherUserId] } },
    });
  });

  async function makeRun(
    runKey: string,
    extra: Partial<{
      state: RunState;
      createdAt: Date;
      leaseUntil: Date | null;
      finishedAt: Date | null;
      personId: string;
      userId: string;
    }> = {},
  ) {
    return prisma.workflowRun.create({
      data: {
        personId: extra.personId ?? personId,
        userId: extra.userId ?? userId,
        workflowId: "wf1",
        runKey,
        state: extra.state ?? starting,
        nextTryAt: now,
        createdAt: extra.createdAt,
        leaseUntil: extra.leaseUntil,
        finishedAt: extra.finishedAt,
      },
    });
  }

  it("gives the lease to exactly one of 20 passes at once", async () => {
    const run = await makeRun("a");
    const leases = await Promise.all(
      Array.from({ length: 20 }, () => takeRunLease(run.id, now)),
    );
    expect(leases.filter(Boolean)).toHaveLength(1);
  });

  it("does not give a lease that is held, gives it again once it ran out", async () => {
    const run = await makeRun("a");
    expect(await takeRunLease(run.id, now)).not.toBeNull();
    expect(
      await takeRunLease(run.id, new Date(now.getTime() + 1000)),
    ).toBeNull();
    const later = new Date(now.getTime() + LEASE_MS + 1);
    expect(await takeRunLease(run.id, later)).not.toBeNull();
  });

  it("never leases a finished run", async () => {
    const run = await makeRun("a", { finishedAt: now });
    expect(await takeRunLease(run.id, now)).toBeNull();
  });

  it("lets the holder renew and release, and refuses a stale holder", async () => {
    const run = await makeRun("a");
    const first = await takeRunLease(run.id, now);
    if (!first) throw new Error("no lease");
    const stale = { ...first };
    const later = new Date(now.getTime() + 60_000);
    expect(await renewRunLease(first, later)).toBe(true);
    expect(first.until.getTime()).toBe(later.getTime() + LEASE_MS);
    expect(await renewRunLease(stale, later)).toBe(false);
    await releaseRunLease(stale);
    expect(
      (await prisma.workflowRun.findUniqueOrThrow({ where: { id: run.id } }))
        .leaseUntil,
    ).not.toBeNull();
    await releaseRunLease(first);
    expect(
      (await prisma.workflowRun.findUniqueOrThrow({ where: { id: run.id } }))
        .leaseUntil,
    ).toBeNull();
  });

  it("writes only while the lease is ours", async () => {
    const run = await makeRun("a");
    const lease = await takeRunLease(run.id, now);
    if (!lease) throw new Error("no lease");
    const next = new Date(now.getTime() + 5 * 60_000);
    expect(
      await writeRun(lease, {
        state: { phase: "running", ctx: runningCtx() },
        engineRunId: "engine-run-1",
        nextTryAt: next,
        tries: 2,
      }),
    ).toBe(true);
    const row = await prisma.workflowRun.findUniqueOrThrow({
      where: { id: run.id },
    });
    expect(readState(row).phase).toBe("running");
    expect(row).toMatchObject({ engineRunId: "engine-run-1", tries: 2 });
    expect(row.nextTryAt.getTime()).toBe(next.getTime());

    // Another pass took over after the lease ran out.
    const later = new Date(now.getTime() + LEASE_MS + 1);
    const taken = await takeRunLease(run.id, later);
    expect(taken).not.toBeNull();
    expect(await writeRun(lease, { tries: 9 })).toBe(false);
    expect(
      (await prisma.workflowRun.findUniqueOrThrow({ where: { id: run.id } }))
        .tries,
    ).toBe(2);
  });

  it("can set and clear finishedAt through writeRun", async () => {
    const run = await makeRun("a");
    const lease = await takeRunLease(run.id, now);
    if (!lease) throw new Error("no lease");
    await writeRun(lease, { finishedAt: now });
    expect(
      (await prisma.workflowRun.findUniqueOrThrow({ where: { id: run.id } }))
        .finishedAt,
    ).toEqual(now);
    await writeRun(lease, { finishedAt: null });
    expect(
      (await prisma.workflowRun.findUniqueOrThrow({ where: { id: run.id } }))
        .finishedAt,
    ).toBeNull();
  });

  it("applies 20 parallel writers under one lease: only the holder's write counts", async () => {
    const run = await makeRun("a");
    const lease = await takeRunLease(run.id, now);
    if (!lease) throw new Error("no lease");
    const results = await Promise.all(
      Array.from({ length: 20 }, (_, i) =>
        writeRun(i === 0 ? lease : { id: run.id, until: new Date(0) }, {
          tries: i + 1,
        }),
      ),
    );
    expect(results.filter(Boolean)).toHaveLength(1);
    expect(
      (await prisma.workflowRun.findUniqueOrThrow({ where: { id: run.id } }))
        .tries,
    ).toBe(1);
  });

  it("refuses a state that does not fit the schema when it is read", async () => {
    const run = await makeRun("a");
    await prisma.workflowRun.update({
      where: { id: run.id },
      data: { state: { phase: "paused" } },
    });
    const row = await prisma.workflowRun.findUniqueOrThrow({
      where: { id: run.id },
    });
    expect(() => readState(row)).toThrow();
  });

  it("keeps one row for a person, workflow and run key", async () => {
    await makeRun("same");
    await expect(makeRun("same")).rejects.toThrow();
    await prisma.workflowRun.createMany({
      data: [
        {
          personId,
          userId,
          workflowId: "wf1",
          runKey: "same",
          state: starting,
          nextTryAt: now,
        },
      ],
      skipDuplicates: true,
    });
    expect(
      await prisma.workflowRun.count({ where: { personId, runKey: "same" } }),
    ).toBe(1);
    // The same key of another person is another run.
    await makeRun("same", { personId: otherPersonId, userId: otherUserId });
  });

  it("takes the rows of a deleted user along", async () => {
    await makeRun("gone", { personId: otherPersonId, userId: otherUserId });
    await prisma.user.delete({ where: { id: otherUserId } });
    expect(
      await prisma.workflowRun.count({ where: { userId: otherUserId } }),
    ).toBe(0);
    await prisma.user.create({
      data: { id: otherUserId, email: `${otherUserId}@example.invalid` },
    });
  });

  it("counts the last 24 hours of one person from open and finished rows", async () => {
    const hour = 60 * 60 * 1000;
    await makeRun("open", {
      state: {
        phase: "running",
        ctx: { ...runningCtx(), letters: 2, modelCalls: 5 },
      },
      createdAt: new Date(now.getTime() - hour),
    });
    await makeRun("done", {
      state: {
        phase: "done",
        counts: { letters: 3, modelCalls: 7, answered: [] },
      },
      createdAt: new Date(now.getTime() - 23 * hour),
      finishedAt: now,
    });
    await makeRun("old", {
      state: {
        phase: "done",
        counts: { letters: 50, modelCalls: 50, answered: [] },
      },
      createdAt: new Date(now.getTime() - 25 * hour),
      finishedAt: now,
    });
    await makeRun("other", {
      personId: otherPersonId,
      userId: otherUserId,
      state: {
        phase: "done",
        counts: { letters: 9, modelCalls: 9, answered: [] },
      },
      createdAt: now,
    });
    await makeRun("waits", {
      state: {
        phase: "sending",
        ctx: { ...runningCtx(), letters: 0, modelCalls: 1 },
        send: {
          stepId: "s1",
          id: "x",
          letter: {},
          stage: "held",
          waitUntil: null,
        },
      } as never,
      createdAt: now,
    });
    // The waiting letter counts as one while it waits.
    expect(await countLast24Hours(personId, now)).toEqual({
      runs: 3,
      letters: 6,
      modelCalls: 13,
    });
    expect(await countLast24Hours(`nobody-${suffix}`, now)).toEqual({
      runs: 0,
      letters: 0,
      modelCalls: 0,
    });
  });
});

function runningCtx() {
  return {
    steps: [{ id: "s1", do: "ask" as const, instruction: "x" }],
    outgoingHash: null,
    trigger: null,
    items: [],
    texts: {},
    draft: null,
    cursor: 0,
    reports: [],
    started: [],
    modelCalls: 0,
    letters: 0,
    answered: [],
  };
}

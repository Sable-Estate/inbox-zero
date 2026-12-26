import type { WorkflowRun } from "@/generated/prisma/client";
import type { Prisma } from "@/generated/prisma/client";
import prisma from "@/utils/prisma";
import { LEASE_MS } from "@/utils/workflows/runner/limits";
import { type RunState, runStateSchema } from "@/utils/workflows/runner/state";

export type RunLease = { id: string; until: Date };

// A lease is taken by a conditional update: only one pass holds it.
export async function takeRunLease(
  id: string,
  now: Date,
): Promise<RunLease | null> {
  const until = new Date(now.getTime() + LEASE_MS);
  const { count } = await prisma.workflowRun.updateMany({
    where: {
      id,
      finishedAt: null,
      OR: [{ leaseUntil: null }, { leaseUntil: { lt: now } }],
    },
    data: { leaseUntil: until },
  });
  return count ? { id, until } : null;
}

export async function renewRunLease(lease: RunLease, now: Date) {
  const until = new Date(now.getTime() + LEASE_MS);
  const { count } = await prisma.workflowRun.updateMany({
    where: { id: lease.id, leaseUntil: lease.until },
    data: { leaseUntil: until },
  });
  if (!count) return false;
  lease.until = until;
  return true;
}

export async function releaseRunLease(lease: RunLease) {
  await prisma.workflowRun.updateMany({
    where: { id: lease.id, leaseUntil: lease.until },
    data: { leaseUntil: null },
  });
}

// Written only while the lease is still ours; false means another pass took over.
export async function writeRun(
  lease: RunLease,
  data: {
    state?: RunState;
    engineRunId?: string;
    nextTryAt?: Date;
    tries?: number;
    finishedAt?: Date | null;
  },
) {
  const { count } = await prisma.workflowRun.updateMany({
    where: { id: lease.id, leaseUntil: lease.until },
    data: {
      ...(data.state && { state: data.state as Prisma.InputJsonValue }),
      ...(data.engineRunId !== undefined && { engineRunId: data.engineRunId }),
      ...(data.nextTryAt && { nextTryAt: data.nextTryAt }),
      ...(data.tries !== undefined && { tries: data.tries }),
      ...(data.finishedAt !== undefined && { finishedAt: data.finishedAt }),
    },
  });
  return count > 0;
}

export function readState(row: Pick<WorkflowRun, "state">): RunState {
  return runStateSchema.parse(row.state);
}

// Runs, letters and model calls of one person in the last 24 hours, counted on
// the rows: a finished run keeps only its counts. A letter that waits counts
// while it waits, so runs at the same time cannot all pass the limit.
export async function countLast24Hours(personId: string, now: Date) {
  const since = new Date(now.getTime() - 24 * 60 * 60 * 1000);
  const [row] = await prisma.$queryRaw<
    { runs: bigint; letters: bigint | null; calls: bigint | null }[]
  >`
    SELECT COUNT(*) AS runs,
      SUM(COALESCE((state->'counts'->>'letters')::int, (state->'ctx'->>'letters')::int, 0)
        + CASE WHEN "finishedAt" IS NULL AND state->>'phase' = 'sending' THEN 1 ELSE 0 END) AS letters,
      SUM(COALESCE((state->'counts'->>'modelCalls')::int, (state->'ctx'->>'modelCalls')::int, 0)) AS calls
    FROM "WorkflowRun"
    WHERE "personId" = ${personId} AND "createdAt" >= ${since}`;
  return {
    runs: Number(row?.runs ?? 0),
    letters: Number(row?.letters ?? 0),
    modelCalls: Number(row?.calls ?? 0),
  };
}

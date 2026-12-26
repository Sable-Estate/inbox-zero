import type { EngineMailItem } from "@/generated/prisma/client";
import prisma from "@/utils/prisma";
import { HOUR_MS, MINUTE_MS } from "@/utils/engine/mail/pass-types";

export const LEASE_MS = 5 * MINUTE_MS;

export class LeaseLost extends Error {}

export type Lease = { connectionId: string; until: Date };

export function failureWaitMs(tries: number) {
  return Math.min(30_000 * 2 ** Math.max(tries - 1, 0), HOUR_MS);
}

export function nextVersion(
  row: Pick<EngineMailItem, "version">,
  readAt: number,
) {
  return Math.max(readAt, Number(row.version ?? 0) + 1);
}

export async function claimReader(connectionId: string, now: Date) {
  const until = new Date(now.getTime() + LEASE_MS);
  const { count } = await prisma.engineMailReader.updateMany({
    where: {
      connectionId,
      OR: [{ leaseUntil: null }, { leaseUntil: { lt: now } }],
    },
    data: { leaseUntil: until },
  });
  return count > 0 ? { connectionId, until } : null;
}

// Fails (and so rolls back the whole transaction) unless this run still holds
// the lease; the row stays locked until the transaction ends.
export function leaseGuard(lease: Lease) {
  return prisma.$queryRaw`
    SELECT 1 / count(*)::int AS held FROM (
      SELECT 1 FROM "EngineMailReader"
      WHERE "connectionId" = ${lease.connectionId}
        AND "leaseUntil" = ${lease.until.toISOString()}::timestamp
      FOR UPDATE) locked`;
}

export function isLeaseGuardFailure(error: unknown) {
  return error instanceof Error && /division by zero/i.test(error.message);
}

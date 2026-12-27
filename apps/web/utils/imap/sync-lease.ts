import prisma from "@/utils/prisma";
import type { SyncLease } from "@/utils/imap/sync";

const LEASE_MS = 5 * 60_000;

/** The lease lives in the database, so runs on different servers also take turns. */
export function createPrismaSyncLease(emailAccountId: string): SyncLease {
  return {
    async acquire() {
      const now = new Date();
      const taken = await prisma.imapConnection.updateMany({
        where: {
          emailAccountId,
          AND: [
            { OR: [{ syncLeaseUntil: null }, { syncLeaseUntil: { lt: now } }] },
            {
              OR: [
                { syncBackoffUntil: null },
                { syncBackoffUntil: { lt: now } },
              ],
            },
          ],
        },
        data: { syncLeaseUntil: new Date(now.getTime() + LEASE_MS) },
      });
      if (taken.count === 1) return "acquired";
      const row = await prisma.imapConnection.findUnique({
        where: { emailAccountId },
        select: { syncBackoffUntil: true },
      });
      return row?.syncBackoffUntil && row.syncBackoffUntil > now
        ? "paused"
        : "busy";
    },
    async release() {
      await prisma.imapConnection.updateMany({
        where: { emailAccountId },
        data: { syncLeaseUntil: null },
      });
    },
    async pause(until) {
      await prisma.imapConnection.updateMany({
        where: { emailAccountId },
        data: { syncBackoffUntil: until },
      });
    },
  };
}

export function createMemoryLease(shared: {
  held: boolean;
  pausedUntil: number;
}): SyncLease {
  return {
    async acquire() {
      if (shared.pausedUntil > Date.now()) return "paused";
      if (shared.held) return "busy";
      shared.held = true;
      return "acquired";
    },
    async release() {
      shared.held = false;
    },
    async pause(until) {
      shared.pausedUntil = until.getTime();
    },
  };
}

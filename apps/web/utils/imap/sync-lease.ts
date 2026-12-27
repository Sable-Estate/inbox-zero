import prisma from "@/utils/prisma";
import type { SyncLease } from "@/utils/imap/sync";

const LEASE_MS = 5 * 60_000;

/** The lease lives in the database, so runs on different servers also take turns. */
export function createPrismaSyncLease(emailAccountId: string): SyncLease {
  // What this run wrote into syncLeaseUntil; another run's value never matches.
  let held: Date | null = null;
  return {
    async acquire() {
      const now = new Date();
      const until = new Date(now.getTime() + LEASE_MS);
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
        data: { syncLeaseUntil: until },
      });
      if (taken.count === 1) {
        held = until;
        return "acquired";
      }
      const row = await prisma.imapConnection.findUnique({
        where: { emailAccountId },
        select: { syncBackoffUntil: true },
      });
      return row?.syncBackoffUntil && row.syncBackoffUntil > now
        ? "paused"
        : "busy";
    },
    async renew() {
      if (!held) return false;
      const until = new Date(Date.now() + LEASE_MS);
      const renewed = await prisma.imapConnection.updateMany({
        where: { emailAccountId, syncLeaseUntil: held },
        data: { syncLeaseUntil: until },
      });
      if (renewed.count !== 1) return false;
      held = until;
      return true;
    },
    async release() {
      if (!held) return;
      await prisma.imapConnection.updateMany({
        where: { emailAccountId, syncLeaseUntil: held },
        data: { syncLeaseUntil: null },
      });
      held = null;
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
    async renew() {
      return shared.held;
    },
    async release() {
      shared.held = false;
    },
    async pause(until) {
      shared.pausedUntil = until.getTime();
    },
  };
}

import prisma from "@/utils/prisma";
import {
  CHAT_READ_LEASE_MS,
  CHAT_READ_LEASE_POLL_MS,
  CHAT_READ_LEASE_WAIT_MS,
} from "./constants";

/**
 * Takes or renews the connection's lease in one conditional statement: it
 * succeeds when nobody holds the lease, the holder's time has passed, or the
 * caller already holds it. With `minIntervalMs` it also requires that the
 * scheduled read did not start this connection inside that interval, and
 * records the start, so a connection starts at most once per interval.
 */
export async function takeChatReadLease(input: {
  connectionId: string;
  owner: string;
  now?: number;
  minIntervalMs?: number;
}): Promise<boolean> {
  const now = input.now ?? Date.now();
  const and: Array<Record<string, unknown>> = [
    {
      OR: [
        { leaseUntil: null },
        { leaseUntil: { lt: new Date(now) } },
        { leaseOwner: input.owner },
      ],
    },
  ];
  if (input.minIntervalMs !== undefined) {
    and.push({
      OR: [
        { lastSlackRunAt: null },
        { lastSlackRunAt: { lt: new Date(now - input.minIntervalMs) } },
      ],
    });
  }

  const { count } = await prisma.chatReadConnection.updateMany({
    where: { id: input.connectionId, isConnected: true, AND: and },
    data: {
      leaseOwner: input.owner,
      leaseUntil: new Date(now + CHAT_READ_LEASE_MS),
      ...(input.minIntervalMs === undefined
        ? {}
        : { lastSlackRunAt: new Date(now) }),
    },
  });
  return count === 1;
}

/**
 * Frees the lease. A scheduled run that stopped before the last conversation
 * passes `restoreLastRunAt`, so the next run goes on with this connection
 * instead of waiting out the 15 minutes.
 */
export async function releaseChatReadLease(input: {
  connectionId: string;
  owner: string;
  restoreLastRunAt?: Date | null;
}): Promise<void> {
  await prisma.chatReadConnection.updateMany({
    where: { id: input.connectionId, leaseOwner: input.owner },
    data: {
      leaseOwner: null,
      leaseUntil: null,
      ...(input.restoreLastRunAt === undefined
        ? {}
        : { lastSlackRunAt: input.restoreLastRunAt }),
    },
  });
}

/** For a person's own Sync press: waits for the running read to end instead of failing. */
export async function waitForChatReadLease(input: {
  connectionId: string;
  owner: string;
  now?: () => number;
  sleep: (ms: number) => Promise<void>;
}): Promise<boolean> {
  const now = input.now ?? Date.now;
  const giveUpAt = now() + CHAT_READ_LEASE_WAIT_MS;
  for (;;) {
    if (
      await takeChatReadLease({
        connectionId: input.connectionId,
        owner: input.owner,
        now: now(),
      })
    ) {
      return true;
    }
    if (now() >= giveUpAt) return false;
    await input.sleep(CHAT_READ_LEASE_POLL_MS);
  }
}

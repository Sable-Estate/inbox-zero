import { afterAll, beforeEach, describe, expect, it } from "vitest";
import prisma from "@/utils/prisma";
import {
  releaseChatReadLease,
  takeChatReadLease,
} from "@/utils/messaging/chat-read/lease";

const userId = "chat-read-lease-user";
const emailAccountId = "chat-read-lease-account";
const MINUTE = 60_000;

describe.skipIf(!process.env.RUN_DB_TESTS)(
  "chat read lease (real database)",
  { timeout: 60_000 },
  () => {
    let connectionId: string;

    beforeEach(async () => {
      await cleanup();
      await prisma.user.create({
        data: { id: userId, email: "chat-read-lease@example.com" },
      });
      const account = await prisma.account.create({
        data: {
          userId,
          provider: "google",
          providerAccountId: "chat-read-lease-provider",
        },
      });
      await prisma.emailAccount.create({
        data: {
          id: emailAccountId,
          accountId: account.id,
          userId,
          email: "chat-read-lease-mailbox@example.com",
        },
      });
      const connection = await prisma.chatReadConnection.create({
        data: {
          provider: "SLACK",
          workspaceId: "T_LEASE",
          emailAccountId,
          scopes: "channels:history",
          isConnected: true,
        },
      });
      connectionId = connection.id;
    });

    afterAll(async () => {
      await cleanup();
      await prisma.$disconnect();
    });

    it("two runs at once do the work once", async () => {
      const now = Date.now();
      const owners = Array.from({ length: 10 }, (_, i) => `run-${i}`);
      const results = await Promise.all(
        owners.map((owner) => takeChatReadLease({ connectionId, owner, now })),
      );
      expect(results.filter(Boolean)).toHaveLength(1);
    });

    it("a scheduled start is claimed once in the interval even when asked together", async () => {
      const now = Date.now();
      const results = await Promise.all(
        ["a", "b", "c"].map((owner) =>
          takeChatReadLease({
            connectionId,
            owner,
            now,
            minIntervalMs: 15 * MINUTE,
          }),
        ),
      );
      expect(results.filter(Boolean)).toHaveLength(1);
    });

    it("is free again 5 minutes after a crash, and at once after release", async () => {
      const now = Date.now();
      expect(await takeChatReadLease({ connectionId, owner: "a", now })).toBe(
        true,
      );
      expect(
        await takeChatReadLease({
          connectionId,
          owner: "b",
          now: now + 4 * MINUTE,
        }),
      ).toBe(false);
      expect(
        await takeChatReadLease({
          connectionId,
          owner: "b",
          now: now + 5 * MINUTE + 1,
        }),
      ).toBe(true);
      await releaseChatReadLease({ connectionId, owner: "b" });
      expect(
        await takeChatReadLease({
          connectionId,
          owner: "c",
          now: now + 5 * MINUTE + 2,
        }),
      ).toBe(true);
    });
  },
);

async function cleanup() {
  await prisma.user.deleteMany({ where: { id: userId } });
}

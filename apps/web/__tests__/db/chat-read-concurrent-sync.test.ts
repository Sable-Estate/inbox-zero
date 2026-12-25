import { afterAll, beforeEach, describe, expect, it } from "vitest";
import prisma from "@/utils/prisma";
import {
  recomputeUnreadCount,
  recordConversationSync,
} from "@/utils/messaging/chat-read/store";

const userId = "chat-read-race-user";
const emailAccountId = "chat-read-race-account";
const WRITERS = 20;

describe.skipIf(!process.env.RUN_DB_TESTS)(
  "chat read conversation writes under concurrency (real database)",
  { timeout: 120_000 },
  () => {
    let connectionId: string;
    let conversationId: string;

    beforeEach(async () => {
      await cleanup();
      await prisma.user.create({
        data: { id: userId, email: "chat-read-race@example.com" },
      });
      const account = await prisma.account.create({
        data: {
          userId,
          provider: "google",
          providerAccountId: "chat-read-race-provider",
        },
      });
      await prisma.emailAccount.create({
        data: {
          id: emailAccountId,
          accountId: account.id,
          userId,
          email: "chat-read-race-mailbox@example.com",
        },
      });
      const connection = await prisma.chatReadConnection.create({
        data: {
          provider: "SLACK",
          workspaceId: "T_RACE",
          emailAccountId,
          scopes: "channels:history",
          accessToken: "xoxp-race",
          isConnected: true,
        },
      });
      connectionId = connection.id;
      const conversation = await prisma.chatReadConversation.create({
        data: {
          connectionId,
          providerConversationId: "C_RACE",
          kind: "CHANNEL",
          participantIds: [],
        },
      });
      conversationId = conversation.id;
    });

    afterAll(async () => {
      await cleanup();
      await prisma.$disconnect();
    });

    it(`${WRITERS} concurrent recordConversationSync calls with mixed times leave the newest lastMessageAt and its own cursor`, async () => {
      const base = Date.now();
      // Shuffled order, so the writer with the newest timestamp is neither
      // first nor last to reach the database.
      const order = shuffledIndexes(WRITERS);

      await Promise.all(
        order.map((index) =>
          recordConversationSync({
            conversationId,
            syncCursor: `cursor-${index}`,
            lastMessageAt: new Date(base + index * 1000),
          }),
        ),
      );

      const row = await prisma.chatReadConversation.findUniqueOrThrow({
        where: { id: conversationId },
      });
      expect(row.lastMessageAt).toEqual(new Date(base + (WRITERS - 1) * 1000));
      expect(row.syncCursor).toBe(`cursor-${WRITERS - 1}`);
    });

    it(`${WRITERS} concurrent inserts racing recomputeUnreadCount leave the count equal to the unread rows actually stored`, async () => {
      await Promise.all(
        Array.from({ length: WRITERS }, (_, index) =>
          (async () => {
            await prisma.chatReadMessage.create({
              data: {
                connectionId,
                conversationId,
                providerMessageId: `race-${index}`,
                sentAt: new Date(),
                text: "fixture",
                isRead: index % 3 === 0,
              },
            });
            await recomputeUnreadCount(conversationId);
          })(),
        ),
      );

      const actualUnread = await prisma.chatReadMessage.count({
        where: { conversationId, isRead: false },
      });
      const row = await prisma.chatReadConversation.findUniqueOrThrow({
        where: { id: conversationId },
      });
      expect(row.unreadCount).toBe(actualUnread);
    });

    it("counts a message committed while the recount waited for the row", async () => {
      const message = (providerMessageId: string) => ({
        connectionId,
        conversationId,
        providerMessageId,
        sentAt: new Date(),
        text: "fixture",
        isRead: false,
      });
      await prisma.chatReadMessage.create({ data: message("first") });

      let recount: Promise<void> | undefined;
      await prisma.$transaction(
        async (tx) => {
          await tx.$queryRaw`
            SELECT "id" FROM "ChatReadConversation"
            WHERE "id" = ${conversationId} FOR NO KEY UPDATE
          `;
          recount = recomputeUnreadCount(conversationId);
          await expect
            .poll(async () => {
              const [waiting] = await prisma.$queryRaw<{ count: number }[]>`
                SELECT COUNT(*)::int AS count FROM pg_stat_activity
                WHERE datname = current_database() AND wait_event_type = 'Lock'
              `;
              return waiting.count;
            })
            .toBeGreaterThan(0);
          await tx.chatReadMessage.create({ data: message("second") });
        },
        { timeout: 20_000 },
      );
      await recount;

      const row = await prisma.chatReadConversation.findUniqueOrThrow({
        where: { id: conversationId },
      });
      expect(row.unreadCount).toBe(2);
    });
  },
);

/** A deterministic shuffle (seeded by index parity), not actually random: this only needs "not in timestamp order", not true randomness. */
function shuffledIndexes(count: number): number[] {
  const indexes = Array.from({ length: count }, (_, index) => index);
  for (let i = indexes.length - 1; i > 0; i--) {
    const j = (i * 7 + 3) % (i + 1);
    [indexes[i], indexes[j]] = [indexes[j], indexes[i]];
  }
  return indexes;
}

async function cleanup() {
  await prisma.user.deleteMany({ where: { id: userId } });
}

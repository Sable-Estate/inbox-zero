import { afterAll, beforeEach, describe, expect, it } from "vitest";
import prisma from "@/utils/prisma";
import {
  getStoredThreadStats,
  listStoredConversationIds,
  purgeExpiredChatMessages,
  removeUnlistedConversations,
  removeUnreturnedMessages,
} from "@/utils/messaging/chat-read/store";

const userId = "chat-read-removals-user";
const emailAccountId = "chat-read-removals-account";
const DAY = 86_400_000;

describe.skipIf(!process.env.RUN_DB_TESTS)(
  "chat read removals (real database)",
  { timeout: 120_000 },
  () => {
    let connectionId: string;

    beforeEach(async () => {
      await cleanup();
      await prisma.user.create({
        data: { id: userId, email: "chat-read-removals@example.com" },
      });
      const account = await prisma.account.create({
        data: {
          userId,
          provider: "google",
          providerAccountId: "chat-read-removals-provider",
        },
      });
      await prisma.emailAccount.create({
        data: {
          id: emailAccountId,
          accountId: account.id,
          userId,
          email: "chat-read-removals-mailbox@example.com",
        },
      });
      const connection = await prisma.chatReadConnection.create({
        data: {
          provider: "SLACK",
          workspaceId: "T_REMOVALS",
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

    async function conversation(providerConversationId: string) {
      return prisma.chatReadConversation.create({
        data: {
          connectionId,
          providerConversationId,
          kind: "DM",
          participantIds: [],
        },
      });
    }

    function messages(
      conversationId: string,
      count: number,
      sentAt: (index: number) => Date,
      prefix: string,
    ) {
      return prisma.chatReadMessage.createMany({
        data: Array.from({ length: count }, (_, i) => ({
          connectionId,
          conversationId,
          providerMessageId: `${prefix}-${i}`,
          sentAt: sentAt(i),
          text: "synthetic",
        })),
      });
    }

    it("a window with 35,000 returned ids removes exactly the two that are missing", async () => {
      const { id: conversationId } = await conversation("C1");
      const sentAt = new Date(Date.now() - DAY);
      await messages(conversationId, 35_002, () => sentAt, "p");
      const returned = Array.from({ length: 35_000 }, (_, i) => `p-${i}`);

      const removed = await removeUnreturnedMessages({
        conversationId,
        from: new Date(Date.now() - 2 * DAY),
        until: new Date(Date.now() + 1000),
        returnedProviderMessageIds: returned,
        rereadThreadIds: [],
      });

      expect(removed).toBe(2);
      const left = await prisma.chatReadMessage.findMany({
        where: {
          conversationId,
          providerMessageId: { in: ["p-35000", "p-35001"] },
        },
      });
      expect(left).toHaveLength(0);
      expect(
        await prisma.chatReadMessage.count({ where: { conversationId } }),
      ).toBe(35_000);
    });

    it("a message stored after the read began is never removed", async () => {
      const { id: conversationId } = await conversation("C1");
      const startedAt = new Date(Date.now() - 1000);
      await messages(
        conversationId,
        1,
        () => new Date(Date.now() - 500),
        "live",
      );

      const removed = await removeUnreturnedMessages({
        conversationId,
        from: new Date(Date.now() - DAY),
        until: startedAt,
        returnedProviderMessageIds: [],
        rereadThreadIds: [],
      });

      expect(removed).toBe(0);
      expect(
        await prisma.chatReadMessage.count({ where: { conversationId } }),
      ).toBe(1);
    });

    it("2,500 old messages in several conversations go, 29 days old stays, the conversations stay, the counts are right", async () => {
      const now = Date.now();
      const a = await conversation("A");
      const b = await conversation("B");
      const c = await conversation("C");
      await messages(a.id, 1500, () => new Date(now - 31 * DAY), "a-old");
      await messages(b.id, 1000, () => new Date(now - 45 * DAY), "b-old");
      await messages(b.id, 3, () => new Date(now - 29 * DAY), "b-new");
      await prisma.chatReadConversation.update({
        where: { id: b.id },
        data: { unreadCount: 1003 },
      });
      await prisma.chatReadConversation.update({
        where: { id: a.id },
        data: { unreadCount: 1500 },
      });

      const done = await purgeExpiredChatMessages({ now });

      expect(done).toEqual({
        messages: 2500,
        conversations: 2,
        complete: true,
      });
      expect(
        await prisma.chatReadMessage.count({ where: { connectionId } }),
      ).toBe(3);
      expect(
        await prisma.chatReadConversation.count({ where: { connectionId } }),
      ).toBe(3);
      const counts = Object.fromEntries(
        (
          await prisma.chatReadConversation.findMany({
            where: { connectionId },
          })
        ).map((row) => [row.id, row.unreadCount]),
      );
      expect(counts).toEqual({ [a.id]: 0, [b.id]: 3, [c.id]: 0 });
    });

    it("counts the stored replies of each thread and finds the newest, in one query", async () => {
      const { id: conversationId } = await conversation("C1");
      const { id: otherId } = await conversation("C2");
      const base = Date.now();
      const at = (minutes: number) => new Date(base - minutes * 60_000);
      const row = (
        conversation: string,
        id: string,
        threadId: string | null,
        sentAt: Date,
      ) => ({
        connectionId,
        conversationId: conversation,
        providerMessageId: id,
        threadId,
        sentAt,
        text: "synthetic",
      });
      await prisma.chatReadMessage.createMany({
        data: [
          row(conversationId, "root", null, at(100)),
          row(conversationId, "r1", "root", at(90)),
          row(conversationId, "r2", "root", at(80)),
          row(conversationId, "s1", "other-root", at(70)),
          row(otherId, "x1", "root", at(5)),
        ],
      });

      const stats = await getStoredThreadStats(conversationId);

      expect([...stats.keys()].sort()).toEqual(["other-root", "root"]);
      expect(stats.get("root")?.replies).toBe(2);
      expect(stats.get("root")?.newestSentAt).toEqual(at(80));
      expect(stats.get("other-root")?.replies).toBe(1);
    });

    it("removes the unlisted among thousands of conversations, with their messages", async () => {
      const listed = await conversation("LISTED");
      const left = await conversation("LEFT");
      await messages(left.id, 3, () => new Date(), "left");
      await prisma.chatReadConversation.createMany({
        data: Array.from({ length: 2400 }, (_, i) => ({
          connectionId,
          providerConversationId: `K${i}`,
          kind: "DM" as const,
          participantIds: [],
        })),
      });
      const keep = (
        await prisma.chatReadConversation.findMany({
          where: { connectionId, providerConversationId: { startsWith: "K" } },
          select: { id: true },
        })
      ).map((row) => row.id);

      const removed = await removeUnlistedConversations({
        connectionId,
        listedConversationIds: [listed.id, ...keep],
        storedBeforeList: await listStoredConversationIds(connectionId),
        listComplete: true,
      });

      expect(removed).toBe(1);
      expect(
        await prisma.chatReadConversation.count({ where: { id: left.id } }),
      ).toBe(0);
      expect(
        await prisma.chatReadMessage.count({ where: { connectionId } }),
      ).toBe(0);
    });
  },
);

async function cleanup() {
  await prisma.user.deleteMany({ where: { id: userId } });
}

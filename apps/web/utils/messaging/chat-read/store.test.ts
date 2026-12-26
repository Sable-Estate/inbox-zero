import { beforeEach, describe, expect, it, vi } from "vitest";

const prismaMock = vi.hoisted(() => ({ current: null as unknown }));

vi.mock("@/utils/prisma", () => ({
  get default() {
    return prismaMock.current;
  },
}));
vi.mock("@/utils/user/release-mailbox", () => ({
  releaseTeamsSubscription: vi.fn(),
}));

import { ChatReadProvider } from "@/generated/prisma/enums";
import { createScopedLogger } from "@/utils/logger";
import { releaseTeamsSubscription } from "@/utils/user/release-mailbox";
import {
  createMemoryChatReadPrisma,
  snapshotStore,
} from "@/__tests__/helpers/memory-chat-read-prisma";
import {
  disconnectChatReadConnection,
  listChatConversations,
  listChatMessages,
  markChatConversationRead,
  purgeExpiredChatMessages,
  removeUnlistedConversations,
  removeUnreturnedMessages,
  searchChatMessages,
  upsertChatConversations,
  upsertChatMessages,
  upsertChatReadConnection,
} from "./store";

const logger = createScopedLogger("chat-read-store-test");

const BOT_ROW = {
  id: "bot-channel-1",
  createdAt: new Date("2026-11-01T00:00:00Z"),
  updatedAt: new Date("2026-12-01T00:00:00Z"),
  provider: "SLACK",
  isConnected: true,
  teamId: "T_OWN_WORKSPACE",
  teamName: "Own Workspace",
  providerUserId: "U_OWNER",
  botUserId: "B_BOT",
  accessToken: "xoxb-bot-token",
  refreshToken: null,
  expiresAt: null,
  emailAccountId: "account-1",
};

async function seedConnectedAccount() {
  const prisma = createMemoryChatReadPrisma({
    messagingChannel: [{ ...BOT_ROW }],
  });
  prismaMock.current = prisma;

  const { id: connectionId } = await upsertChatReadConnection({
    emailAccountId: "account-1",
    provider: ChatReadProvider.SLACK,
    workspaceId: "T_OWN_WORKSPACE",
    workspaceName: "Own Workspace",
    providerUserId: "U_OWNER",
    accessToken: "xoxp-user-token",
    refreshToken: null,
    expiresAt: null,
    scopes: "channels:history,im:history",
    logger,
  });

  const [conversationId] = await upsertChatConversations(connectionId, [
    {
      providerConversationId: "C_FIXTURE",
      name: "fixture-channel",
      kind: "CHANNEL",
      participantIds: ["U_OWNER", "U_OTHER"],
    },
  ]);

  await upsertChatMessages({
    connectionId,
    conversationId,
    messages: [
      {
        providerMessageId: "1700000000.000100",
        senderId: "U_OTHER",
        senderName: "Fixture Person",
        sentAt: new Date("2026-12-20T09:00:00Z"),
        text: "fixture message one",
        permalink: null,
        threadId: null,
      },
      {
        providerMessageId: "1700000001.000100",
        senderId: "U_OWNER",
        senderName: "Owner",
        sentAt: new Date("2026-12-20T09:05:00Z"),
        text: "fixture message two",
        permalink: null,
        threadId: null,
      },
    ],
  });

  return { prisma, connectionId, conversationId };
}

describe("chat read store", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("lists conversations and messages for the owning account", async () => {
    const { conversationId } = await seedConnectedAccount();

    const conversations = await listChatConversations({
      emailAccountId: "account-1",
    });
    expect(conversations).toHaveLength(1);
    expect(conversations[0]).toMatchObject({
      name: "fixture-channel",
      kind: "CHANNEL",
      provider: "SLACK",
    });

    const { conversation, messages } = await listChatMessages({
      emailAccountId: "account-1",
      conversationId,
    });
    expect(conversation?.name).toBe("fixture-channel");
    expect(messages.map((message) => message.text)).toEqual([
      "fixture message one",
      "fixture message two",
    ]);
  });

  it("never returns another account's messages, even when it names their conversation id", async () => {
    const { conversationId } = await seedConnectedAccount();

    const conversations = await listChatConversations({
      emailAccountId: "account-2",
    });
    expect(conversations).toEqual([]);

    const stolen = await listChatMessages({
      emailAccountId: "account-2",
      conversationId,
    });
    expect(stolen.conversation).toBeNull();
    expect(stolen.messages).toEqual([]);

    const hits = await searchChatMessages({
      emailAccountId: "account-2",
      text: "fixture",
    });
    expect(hits).toEqual([]);
  });

  it("filters by source, person, text and date", async () => {
    await seedConnectedAccount();

    expect(
      await searchChatMessages({
        emailAccountId: "account-1",
        source: "TEAMS",
      }),
    ).toEqual([]);

    expect(
      await searchChatMessages({
        emailAccountId: "account-1",
        source: "SLACK",
      }),
    ).toHaveLength(2);

    expect(
      await searchChatMessages({
        emailAccountId: "account-1",
        person: "fixture person",
      }),
    ).toHaveLength(1);

    expect(
      await searchChatMessages({
        emailAccountId: "account-1",
        text: "message two",
      }),
    ).toHaveLength(1);

    expect(
      await searchChatMessages({
        emailAccountId: "account-1",
        from: new Date("2026-12-20T09:02:00Z"),
      }),
    ).toHaveLength(1);

    expect(
      await searchChatMessages({
        emailAccountId: "account-1",
        to: new Date("2026-12-19T00:00:00Z"),
      }),
    ).toEqual([]);
  });

  it("upserts a re-synced message instead of storing a second copy", async () => {
    const { prisma, connectionId, conversationId } =
      await seedConnectedAccount();

    await upsertChatMessages({
      connectionId,
      conversationId,
      messages: [
        {
          providerMessageId: "1700000000.000100",
          senderId: "U_OTHER",
          senderName: "Fixture Person",
          sentAt: new Date("2026-12-20T09:00:00Z"),
          text: "fixture message one (edited text arrives on resync)",
          permalink: null,
          threadId: null,
        },
      ],
    });

    expect(prisma.__store.chatReadMessage).toHaveLength(2);
  });

  it("marks a conversation read only for the caller's account", async () => {
    const { prisma, conversationId } = await seedConnectedAccount();

    await markChatConversationRead({
      emailAccountId: "account-2",
      conversationId,
    });
    expect(
      prisma.__store.chatReadMessage.every((row) => row.isRead === false),
    ).toBe(true);

    await markChatConversationRead({
      emailAccountId: "account-1",
      conversationId,
    });
    expect(
      prisma.__store.chatReadMessage.every((row) => row.isRead === true),
    ).toBe(true);
  });

  it("disconnect deletes tokens, conversations and messages, and leaves the bot row byte-for-byte unchanged", async () => {
    const { prisma } = await seedConnectedAccount();
    const botBefore = snapshotStore(prisma.__store, "messagingChannel");
    expect(prisma.__store.chatReadConnection).toHaveLength(1);
    expect(prisma.__store.chatReadConversation).toHaveLength(1);
    expect(prisma.__store.chatReadMessage).toHaveLength(2);

    const removed = await disconnectChatReadConnection({
      emailAccountId: "account-1",
      provider: ChatReadProvider.SLACK,
      logger,
    });

    expect(removed).toEqual({ removedMessages: 2, removedConversations: 1 });
    expect(prisma.__store.chatReadConnection).toHaveLength(0);
    expect(prisma.__store.chatReadConversation).toHaveLength(0);
    expect(prisma.__store.chatReadMessage).toHaveLength(0);

    expect(snapshotStore(prisma.__store, "messagingChannel")).toBe(botBefore);
    expect(prisma.__store.messagingChannel[0]).toEqual(BOT_ROW);
  });

  it("a different provider account starts empty while the same account keeps its rows", async () => {
    const { prisma, connectionId } = await seedConnectedAccount();
    const botBefore = snapshotStore(prisma.__store, "messagingChannel");

    const same = await upsertChatReadConnection({
      emailAccountId: "account-1",
      provider: ChatReadProvider.SLACK,
      workspaceId: "T_OWN_WORKSPACE",
      workspaceName: "Renamed Workspace",
      providerUserId: "U_OWNER",
      accessToken: "new-token",
      refreshToken: null,
      expiresAt: null,
      scopes: "channels:history",
      logger,
    });
    expect(same.id).toBe(connectionId);
    expect(prisma.__store.chatReadMessage).toHaveLength(2);

    const replacement = await upsertChatReadConnection({
      emailAccountId: "account-1",
      provider: ChatReadProvider.SLACK,
      workspaceId: "T_OWN_WORKSPACE",
      workspaceName: "Own Workspace",
      providerUserId: "U_REPLACEMENT",
      accessToken: "replacement-token",
      refreshToken: null,
      expiresAt: null,
      scopes: "channels:history",
      logger,
    });
    expect(replacement.id).not.toBe(connectionId);
    expect(prisma.__store.chatReadMessage).toHaveLength(0);
    expect(prisma.__store.chatReadConversation).toHaveLength(0);
    expect(snapshotStore(prisma.__store, "messagingChannel")).toBe(botBefore);
  });

  it("a stored empty Teams user id differs from a newly identified account", async () => {
    const prisma = createMemoryChatReadPrisma();
    prismaMock.current = prisma;
    vi.mocked(releaseTeamsSubscription).mockResolvedValue(undefined);
    const input = {
      emailAccountId: "account-1",
      provider: ChatReadProvider.TEAMS,
      workspaceId: "tenant",
      workspaceName: null,
      providerUserId: null,
      accessToken: "old-token",
      refreshToken: null,
      expiresAt: null,
      scopes: "Chat.Read",
      logger,
    };
    const old = await upsertChatReadConnection(input);
    const replacement = await upsertChatReadConnection({
      ...input,
      providerUserId: "new-user",
    });

    expect(replacement.id).not.toBe(old.id);
    expect(releaseTeamsSubscription).toHaveBeenCalledTimes(1);
  });

  it("disconnect for one account cannot touch another account's data", async () => {
    const { prisma } = await seedConnectedAccount();

    const removed = await disconnectChatReadConnection({
      emailAccountId: "account-2",
      provider: ChatReadProvider.SLACK,
      logger,
    });

    expect(removed).toEqual({ removedMessages: 0, removedConversations: 0 });
    expect(prisma.__store.chatReadMessage).toHaveLength(2);
  });

  it("still disconnects Teams when ending its subscription fails", async () => {
    const { prisma } = await seedConnectedAccount();
    await upsertChatReadConnection({
      emailAccountId: "account-1",
      provider: ChatReadProvider.TEAMS,
      workspaceId: "fixture-tenant",
      workspaceName: null,
      providerUserId: null,
      accessToken: "fixture-access-token",
      refreshToken: null,
      expiresAt: null,
      scopes: "fixture-scope",
      logger,
    });
    vi.mocked(releaseTeamsSubscription).mockRejectedValue(
      new Error("fixture subscription failure"),
    );

    await disconnectChatReadConnection({
      emailAccountId: "account-1",
      provider: ChatReadProvider.TEAMS,
      logger,
    });

    expect(releaseTeamsSubscription).toHaveBeenCalledTimes(1);
    expect(prisma.__store.chatReadConnection).toHaveLength(1);
    expect(prisma.__store.chatReadConnection[0].provider).toBe("SLACK");
  });

  it("counts a message as created only when its row did not exist, however recent the row is", async () => {
    const { connectionId, conversationId } = await seedConnectedAccount();
    const message = {
      providerMessageId: "1700000000.000100",
      senderId: "U_OTHER",
      senderName: "Fixture Person",
      sentAt: new Date("2026-12-20T09:00:00Z"),
      text: "fixture message one",
      permalink: null,
      threadId: null,
    };

    // The seeded row was written moments ago, so a createdAt-vs-clock guess
    // would call this redelivery "created".
    const again = await upsertChatMessages({
      connectionId,
      conversationId,
      messages: [message],
    });
    expect(again).toEqual({ created: 0, unchanged: 1 });

    const fresh = await upsertChatMessages({
      connectionId,
      conversationId,
      messages: [{ ...message, providerMessageId: "1700000009.000100" }],
    });
    expect(fresh).toEqual({ created: 1, unchanged: 0 });
  });

  it("sets the unread count from the messages still unread when marking read", async () => {
    const { prisma, conversationId } = await seedConnectedAccount();
    prisma.__store.chatReadConversation[0].unreadCount = 7;
    const messageUpdateMany = prisma.chatReadMessage.updateMany;
    // A message that arrives after the update but before the count stays unread.
    prisma.chatReadMessage.updateMany = async (args) => {
      const result = await messageUpdateMany(args);
      prisma.__store.chatReadMessage.push({
        id: "late",
        connectionId: prisma.__store.chatReadMessage[0].connectionId,
        conversationId,
        isRead: false,
      });
      return result;
    };

    await markChatConversationRead({
      emailAccountId: "account-1",
      conversationId,
    });

    expect(prisma.__store.chatReadConversation[0].unreadCount).toBe(1);
  });

  it("skips a search hit whose connection is not one of the caller's", async () => {
    const { prisma } = await seedConnectedAccount();
    const findMany = prisma.chatReadMessage.findMany;
    prisma.chatReadMessage.findMany = async (args) => {
      const rows = await findMany(args);
      return [
        ...rows,
        { ...rows[0], id: "orphan", connectionId: "missing-connection" },
      ];
    };

    const hits = await searchChatMessages({ emailAccountId: "account-1" });

    expect(hits).toHaveLength(2);
    expect(hits.every((hit) => hit.provider === ChatReadProvider.SLACK)).toBe(
      true,
    );
    expect(hits.some((hit) => hit.id === "orphan")).toBe(false);
  });
});

describe("chat read store paging", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  /** 250 messages, 10ms apart, with two pairs of equal timestamps sprinkled in. */
  async function seedManyMessages() {
    const prisma = createMemoryChatReadPrisma();
    prismaMock.current = prisma;

    const { id: connectionId } = await upsertChatReadConnection({
      emailAccountId: "account-1",
      provider: ChatReadProvider.SLACK,
      workspaceId: "T_FIXTURE",
      workspaceName: "Fixture",
      providerUserId: "U_OWNER",
      accessToken: "xoxp-token",
      refreshToken: null,
      expiresAt: null,
      scopes: "channels:history",
      logger,
    });
    const [conversationId] = await upsertChatConversations(connectionId, [
      {
        providerConversationId: "C_MANY",
        name: "many-messages",
        kind: "CHANNEL",
        participantIds: ["U_OWNER"],
      },
    ]);

    const base = new Date("2026-12-01T00:00:00Z").getTime();
    const messages = Array.from({ length: 250 }, (_, index) => {
      // Messages 100 and 101 (and 150/151) share a timestamp, so a page
      // boundary that lands there is still exercised by the id tie-break.
      const tieGroup =
        index === 100 || index === 101
          ? 100
          : index === 150 || index === 151
            ? 150
            : index;
      return {
        providerMessageId: `msg-${String(index).padStart(4, "0")}`,
        senderId: "U_OWNER",
        senderName: "Owner",
        sentAt: new Date(base + tieGroup * 10),
        text: `message ${index}`,
        permalink: null,
        threadId: null,
      };
    });
    await upsertChatMessages({ connectionId, conversationId, messages });

    return { prisma, connectionId, conversationId };
  }

  it("returns the newest 50 messages first, oldest of the page first", async () => {
    const { conversationId } = await seedManyMessages();

    const { messages, hasMore, nextBefore } = await listChatMessages({
      emailAccountId: "account-1",
      conversationId,
    });

    expect(messages).toHaveLength(50);
    expect(hasMore).toBe(true);
    expect(nextBefore).not.toBeNull();
    // Reading order: oldest of the page first, newest message last.
    expect(messages[0].providerMessageId).toBe("msg-0200");
    expect(messages.at(-1)?.providerMessageId).toBe("msg-0249");
  });

  it("walks five pages that together cover every message exactly once, including the tied timestamps", async () => {
    const { conversationId } = await seedManyMessages();

    const seen: string[] = [];
    let before: { sentAt: Date; id: string } | undefined;
    for (let page = 0; page < 5; page++) {
      const result = await listChatMessages({
        emailAccountId: "account-1",
        conversationId,
        before,
      });
      seen.unshift(
        ...result.messages.map((message) => message.providerMessageId),
      );
      if (page < 4) {
        expect(result.hasMore).toBe(true);
        expect(result.nextBefore).not.toBeNull();
      } else {
        expect(result.hasMore).toBe(false);
        expect(result.nextBefore).toBeNull();
      }
      before = result.nextBefore ?? undefined;
    }

    expect(seen).toHaveLength(250);
    expect(new Set(seen).size).toBe(250);
    expect(seen).toEqual(
      Array.from(
        { length: 250 },
        (_, index) => `msg-${String(index).padStart(4, "0")}`,
      ),
    );
  });

  it("gives another account's conversation id nothing", async () => {
    const { conversationId } = await seedManyMessages();

    const result = await listChatMessages({
      emailAccountId: "account-2",
      conversationId,
    });

    expect(result).toEqual({
      conversation: null,
      messages: [],
      hasMore: false,
      nextBefore: null,
    });
  });

  it("clamps an oversized limit to the maximum page size", async () => {
    const { conversationId } = await seedManyMessages();

    const { messages, hasMore } = await listChatMessages({
      emailAccountId: "account-1",
      conversationId,
      limit: 10_000,
    });

    expect(messages).toHaveLength(200);
    expect(hasMore).toBe(true);
  });
});

describe("purgeExpiredChatMessages", () => {
  const day = 86_400_000;
  const now = new Date("2026-12-20T00:00:00Z");

  function seed(
    counts: Array<{ conversation: string; old: number; recent: number }>,
  ) {
    const prisma = createMemoryChatReadPrisma();
    prismaMock.current = prisma;
    for (const { conversation, old, recent } of counts) {
      prisma.__store.chatReadConversation.push({
        id: conversation,
        connectionId: "c1",
        unreadCount: old + recent,
        pendingFetch: false,
      });
      for (let i = 0; i < old + recent; i++) {
        prisma.__store.chatReadMessage.push({
          id: `${conversation}-${i}`,
          connectionId: "c1",
          conversationId: conversation,
          providerMessageId: `${conversation}-${i}`,
          sentAt: new Date(now.getTime() - (i < old ? 31 : 29) * day),
          text: "synthetic",
          isRead: false,
        });
      }
    }
    return prisma;
  }

  it("deletes messages older than 30 days, recounts unread and keeps every conversation", async () => {
    const prisma = seed([
      { conversation: "mixed", old: 1, recent: 1 },
      { conversation: "old-only", old: 1, recent: 0 },
      { conversation: "untouched", old: 0, recent: 0 },
    ]);

    const done = await purgeExpiredChatMessages({ now: now.getTime() });

    expect(done).toEqual({ messages: 2, conversations: 2, complete: true });
    expect(prisma.__store.chatReadMessage.map((m) => m.id)).toEqual([
      "mixed-1",
    ]);
    expect(prisma.__store.chatReadConversation.map((c) => c.id).sort()).toEqual(
      ["mixed", "old-only", "untouched"],
    );
    const counts = Object.fromEntries(
      prisma.__store.chatReadConversation.map((c) => [c.id, c.unreadCount]),
    );
    expect(counts).toEqual({ mixed: 1, "old-only": 0, untouched: 0 });
  });

  it("deletes in groups of at most 1,000 ids", async () => {
    const prisma = seed([
      { conversation: "a", old: 1500, recent: 0 },
      { conversation: "b", old: 1000, recent: 2 },
    ]);
    const spy = vi.spyOn(prisma.chatReadMessage, "deleteMany");

    const done = await purgeExpiredChatMessages({ now: now.getTime() });

    expect(done.messages).toBe(2500);
    expect(spy).toHaveBeenCalledTimes(3);
    for (const [args] of spy.mock.calls) {
      expect(
        (args as { where: { id: { in: string[] } } }).where.id.in.length,
      ).toBeLessThanOrEqual(1000);
    }
    expect(prisma.__store.chatReadMessage).toHaveLength(2);
  });

  it("starts no group after the deadline and says it did not finish", async () => {
    const prisma = seed([{ conversation: "a", old: 2500, recent: 0 }]);
    let clockNow = 0;
    const clock = () => clockNow++;

    const done = await purgeExpiredChatMessages({
      now: now.getTime(),
      deadlineAt: 2,
      clock,
    });

    expect(done).toEqual({ messages: 2000, conversations: 1, complete: false });
    expect(prisma.__store.chatReadMessage).toHaveLength(500);
  });
});

describe("removals", () => {
  const seedConversations = (ids: string[], createdAt: Date) => {
    const prisma = createMemoryChatReadPrisma();
    prismaMock.current = prisma;
    for (const id of ids) {
      prisma.__store.chatReadConversation.push({
        id,
        connectionId: "c1",
        createdAt,
      });
      prisma.__store.chatReadMessage.push({
        id: `${id}-m`,
        connectionId: "c1",
        conversationId: id,
        providerMessageId: `${id}-m`,
        sentAt: createdAt,
        createdAt,
        text: "synthetic",
      });
    }
    return prisma;
  };
  const before = new Date("2026-12-01T00:00:00Z");
  const asked = new Date("2026-12-02T00:00:00Z");

  it("a left conversation goes with its messages; the listed ones stay", async () => {
    const prisma = seedConversations(["kept", "left"], before);
    const removed = await removeUnlistedConversations({
      connectionId: "c1",
      listedConversationIds: ["kept"],
      listStartedAt: asked,
      listComplete: true,
    });
    expect(removed).toBe(1);
    expect(prisma.__store.chatReadConversation.map((c) => c.id)).toEqual([
      "kept",
    ]);
    expect(prisma.__store.chatReadMessage.map((m) => m.id)).toEqual(["kept-m"]);
  });

  it("an empty list removes nothing", async () => {
    const prisma = seedConversations(["a", "b"], before);
    await removeUnlistedConversations({
      connectionId: "c1",
      listedConversationIds: [],
      listStartedAt: asked,
      listComplete: true,
    });
    expect(prisma.__store.chatReadConversation).toHaveLength(2);
  });

  it("a list that was not read to its end removes nothing", async () => {
    const prisma = seedConversations(["a", "b"], before);
    await removeUnlistedConversations({
      connectionId: "c1",
      listedConversationIds: ["a"],
      listStartedAt: asked,
      listComplete: false,
    });
    expect(prisma.__store.chatReadConversation).toHaveLength(2);
  });

  it("a conversation that arrived after the list was asked for stays", async () => {
    const prisma = seedConversations(["old", "live"], before);
    prisma.__store.chatReadConversation[1].createdAt = new Date(
      asked.getTime() + 1,
    );
    await removeUnlistedConversations({
      connectionId: "c1",
      listedConversationIds: ["listed"],
      listStartedAt: asked,
      listComplete: true,
    });
    expect(prisma.__store.chatReadConversation.map((c) => c.id)).toEqual([
      "live",
    ]);
  });

  it("takes no more than 1,000 ids in a statement, however many conversations", async () => {
    const ids = Array.from({ length: 2500 }, (_, i) => `c${i}`);
    const prisma = seedConversations(ids, before);
    const spies = [
      vi.spyOn(prisma.chatReadConversation, "deleteMany"),
      vi.spyOn(prisma.chatReadMessage, "deleteMany"),
    ];
    const removed = await removeUnlistedConversations({
      connectionId: "c1",
      listedConversationIds: ids.slice(0, 5),
      listStartedAt: asked,
      listComplete: true,
    });
    expect(removed).toBe(2495);
    for (const spy of spies) {
      for (const [args] of spy.mock.calls) {
        const where = (args as { where: Record<string, { in: string[] }> })
          .where;
        expect(
          (where.id ?? where.conversationId).in.length,
        ).toBeLessThanOrEqual(1000);
      }
    }
  });

  it("removeUnreturnedMessages keeps messages stored after the read began and takes at most 1,000 ids", async () => {
    const prisma = createMemoryChatReadPrisma();
    prismaMock.current = prisma;
    const from = new Date("2026-12-01T00:00:00Z");
    const until = new Date("2026-12-10T00:00:00Z");
    for (let i = 0; i < 2500; i++) {
      prisma.__store.chatReadMessage.push({
        id: `m${i}`,
        conversationId: "conv",
        providerMessageId: `p${i}`,
        threadId: null,
        sentAt: new Date("2026-12-05T00:00:00Z"),
        createdAt: new Date("2026-12-05T00:00:00Z"),
      });
    }
    prisma.__store.chatReadMessage.push({
      id: "live",
      conversationId: "conv",
      providerMessageId: "live-p",
      threadId: null,
      sentAt: new Date("2026-12-09T00:00:00Z"),
      createdAt: new Date("2026-12-10T00:00:01Z"),
    });
    const spy = vi.spyOn(prisma.chatReadMessage, "deleteMany");

    const removed = await removeUnreturnedMessages({
      conversationId: "conv",
      from,
      until,
      returnedProviderMessageIds: Array.from(
        { length: 2498 },
        (_, i) => `p${i}`,
      ),
      rereadThreadIds: [],
    });

    expect(removed).toBe(2);
    expect(
      prisma.__store.chatReadMessage.map((m) => m.id).includes("live"),
    ).toBe(true);
    for (const [args] of spy.mock.calls) {
      expect(
        (args as { where: { id: { in: string[] } } }).where.id.in.length,
      ).toBeLessThanOrEqual(1000);
    }
  });
});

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
  it("deletes messages older than 30 days, recounts unread and drops emptied conversations", async () => {
    const now = new Date("2026-12-20T00:00:00Z");
    const day = 86_400_000;
    const prisma = createMemoryChatReadPrisma();
    prismaMock.current = prisma;
    const row = (conversationId: string, id: string, ageDays: number) => ({
      id,
      connectionId: "c1",
      conversationId,
      providerMessageId: id,
      sentAt: new Date(now.getTime() - ageDays * day),
      text: "synthetic",
      isRead: false,
    });
    prisma.__store.chatReadConversation.push(
      { id: "mixed", connectionId: "c1", unreadCount: 2, pendingFetch: false },
      {
        id: "old-only",
        connectionId: "c1",
        unreadCount: 1,
        pendingFetch: false,
      },
      {
        id: "untouched",
        connectionId: "c1",
        unreadCount: 0,
        pendingFetch: false,
      },
    );
    prisma.__store.chatReadMessage.push(
      row("mixed", "m-old", 45),
      row("mixed", "m-new", 2),
      row("old-only", "o-old", 31),
    );

    const removed = await purgeExpiredChatMessages({ now: now.getTime() });

    expect(removed).toEqual({ messages: 2, conversations: 1 });
    expect(prisma.__store.chatReadMessage.map((m) => m.id)).toEqual(["m-new"]);
    expect(prisma.__store.chatReadConversation.map((c) => c.id).sort()).toEqual(
      ["mixed", "untouched"],
    );
  });
});

import { beforeEach, describe, expect, it, vi } from "vitest";

const prismaMock = vi.hoisted(() => ({ current: null as unknown }));

vi.mock("@/utils/prisma", () => ({
  get default() {
    return prismaMock.current;
  },
}));

import { ChatReadProvider } from "@/generated/prisma/enums";
import {
  createMemoryChatReadPrisma,
  snapshotStore,
  type MemoryChatReadPrisma,
} from "@/__tests__/helpers/memory-chat-read-prisma";
import {
  disconnectChatReadConnection,
  listChatConversations,
  listChatMessages,
  markChatConversationRead,
  searchChatMessages,
  upsertChatConversations,
  upsertChatMessages,
  upsertChatReadConnection,
} from "./store";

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
  const prisma = createMemoryChatReadPrisma({ messagingChannel: [{ ...BOT_ROW }] });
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
      await searchChatMessages({ emailAccountId: "account-1", source: "TEAMS" }),
    ).toEqual([]);

    expect(
      await searchChatMessages({ emailAccountId: "account-1", source: "SLACK" }),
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
    const { prisma, connectionId, conversationId } = await seedConnectedAccount();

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
    expect(prisma.__store.chatReadMessage.every((row) => row.isRead === true)).toBe(
      true,
    );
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
    });

    expect(removed).toEqual({ removedMessages: 0, removedConversations: 0 });
    expect(prisma.__store.chatReadMessage).toHaveLength(2);
  });
});

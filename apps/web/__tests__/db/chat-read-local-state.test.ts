import { afterAll, beforeEach, describe, expect, it } from "vitest";
import prisma from "@/utils/prisma";
import {
  listChatConversations,
  markChatConversationRead,
  markChatConversationUnread,
  setChatConversationDone,
  upsertChatMessages,
} from "@/utils/messaging/chat-read/store";

const userId = "chat-local-state-user";
const accountId = "chat-local-state-account";
const otherAccountId = "chat-local-state-other-account";
let connectionId: string;
let conversationId: string;

describe.skipIf(!process.env.RUN_DB_TESTS)("chat local Done and unread", () => {
  beforeEach(async () => {
    await cleanup();
    await prisma.user.create({
      data: { id: userId, email: "chat-local-state@example.com" },
    });
    for (const [id, email] of [
      [accountId, "local-state-one@example.com"],
      [otherAccountId, "local-state-two@example.com"],
    ] as const) {
      const account = await prisma.account.create({
        data: { userId, provider: "google", providerAccountId: id },
      });
      await prisma.emailAccount.create({
        data: { id, accountId: account.id, userId, email },
      });
    }
    const connection = await prisma.chatReadConnection.create({
      data: {
        provider: "SLACK",
        providerUserId: "OWN",
        workspaceId: "WORKSPACE",
        emailAccountId: accountId,
        scopes: "fixture",
        accessToken: "fixture",
      },
    });
    connectionId = connection.id;
    const conversation = await prisma.chatReadConversation.create({
      data: {
        connectionId,
        providerConversationId: "CONVERSATION",
        kind: "CHANNEL",
        participantIds: ["OWN", "OTHER"],
      },
    });
    conversationId = conversation.id;
    await addMessage("first", "OTHER", false);
  });

  afterAll(async () => {
    await cleanup();
    await prisma.$disconnect();
  });

  it("Done and Mark unread only change the signed-in person's conversation", async () => {
    await setChatConversationDone({
      emailAccountId: otherAccountId,
      conversationId,
      done: true,
    });
    await markChatConversationUnread({
      emailAccountId: otherAccountId,
      conversationId,
    });
    expect(await state()).toMatchObject({ doneAt: null, markedUnreadAt: null });

    await setChatConversationDone({
      emailAccountId: accountId,
      conversationId,
      done: true,
    });
    await markChatConversationRead({
      emailAccountId: accountId,
      conversationId,
    });
    await markChatConversationUnread({
      emailAccountId: accountId,
      conversationId,
    });
    expect((await state()).doneAt).not.toBeNull();
    expect((await state()).markedUnreadAt).not.toBeNull();
    expect(await listChatConversations({ emailAccountId: accountId })).toEqual(
      [],
    );
    expect(
      await listChatConversations({
        emailAccountId: accountId,
        includeDone: true,
      }),
    ).toHaveLength(1);
  });

  it("Mark unread survives the next provider read", async () => {
    await markChatConversationRead({
      emailAccountId: accountId,
      conversationId,
    });
    await markChatConversationUnread({
      emailAccountId: accountId,
      conversationId,
    });
    await upsertChatMessages({
      connectionId,
      conversationId,
      messages: [
        {
          providerMessageId: "first",
          senderId: "OTHER",
          senderName: "Lee",
          sentAt: new Date("2026-12-25T09:00:00Z"),
          text: "edited",
          permalink: null,
          threadId: null,
          isRead: true,
        },
      ],
    });
    expect((await state()).unreadCount).toBe(1);
    expect(
      (
        await prisma.chatReadMessage.findFirstOrThrow({
          where: { providerMessageId: "first" },
        })
      ).isRead,
    ).toBe(false);
  });

  it("a new message from another person ends Done but an own message does not", async () => {
    await setChatConversationDone({
      emailAccountId: accountId,
      conversationId,
      done: true,
    });
    await addMessage("own", "OWN", true);
    expect((await state()).doneAt).not.toBeNull();
    await addMessage("incoming", "OTHER", false);
    expect((await state()).doneAt).toBeNull();
  });

  it("Undo restores a Done conversation", async () => {
    await setChatConversationDone({
      emailAccountId: accountId,
      conversationId,
      done: true,
    });
    await setChatConversationDone({
      emailAccountId: accountId,
      conversationId,
      done: false,
    });
    expect((await state()).doneAt).toBeNull();
    expect(
      await listChatConversations({ emailAccountId: accountId }),
    ).toHaveLength(1);
  });
});

async function addMessage(
  providerMessageId: string,
  senderId: string,
  isRead: boolean,
) {
  await upsertChatMessages({
    connectionId,
    conversationId,
    messages: [
      {
        providerMessageId,
        senderId,
        senderName: senderId,
        sentAt: new Date(
          `2026-12-25T09:${providerMessageId === "first" ? "00" : providerMessageId === "own" ? "01" : "02"}:00Z`,
        ),
        text: "fixture",
        permalink: null,
        threadId: null,
        isRead,
      },
    ],
  });
}

async function state() {
  return prisma.chatReadConversation.findUniqueOrThrow({
    where: { id: conversationId },
  });
}

async function cleanup() {
  await prisma.user.deleteMany({ where: { id: userId } });
}

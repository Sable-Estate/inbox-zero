import { beforeEach, describe, expect, it, vi } from "vitest";

const prisma = vi.hoisted(() => ({
  chatReadConnection: { findMany: vi.fn() },
  chatReadConversation: { findMany: vi.fn() },
}));

vi.mock("@/utils/prisma", () => ({ default: prisma }));
vi.mock("@/utils/user/release-mailbox", () => ({
  releaseTeamsSubscription: vi.fn(),
}));

import { listChatConversations } from "./store";

describe("conversation list query", () => {
  beforeEach(() => vi.clearAllMocks());

  it("returns the newest surviving line for 200 conversations in one query", async () => {
    prisma.chatReadConnection.findMany.mockResolvedValue([
      { id: "connection", provider: "SLACK" },
    ]);
    prisma.chatReadConversation.findMany.mockResolvedValue(
      Array.from({ length: 200 }, (_, index) => ({
        id: `conversation-${index}`,
        providerConversationId: `C${index}`,
        name: `Conversation ${index}`,
        kind: "CHANNEL",
        lastMessageAt: new Date("2026-12-25T09:30:00Z"),
        unreadCount: 0,
        syncError: null,
        webUrl: null,
        connection: {
          provider: "SLACK",
          workspaceId: "W",
          workspaceName: "Workspace",
          providerUserId: "OWN",
        },
        messages: [
          {
            id: `message-${index}`,
            providerMessageId: `P${index}`,
            senderId: "OTHER",
            senderName: "Lee",
            sentAt: new Date("2026-12-25T09:30:00Z"),
            text: "Latest surviving message",
            permalink: null,
            threadId: null,
            isRead: true,
          },
        ],
      })),
    );

    const result = await listChatConversations({ emailAccountId: "account" });

    expect(result).toHaveLength(200);
    expect(result[199].lastMessage?.text).toBe("Latest surviving message");
    expect(prisma.chatReadConversation.findMany).toHaveBeenCalledTimes(1);
    expect(
      prisma.chatReadConversation.findMany.mock.calls[0][0].include.messages,
    ).toMatchObject({ take: 1 });
  });
});

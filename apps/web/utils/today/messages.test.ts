import { beforeEach, describe, expect, it, vi } from "vitest";
import { createTestLogger } from "@/__tests__/helpers";
import { loadUnansweredChats } from "@/utils/today/messages";
import type { StoredConversation } from "@/utils/messaging/chat-read/store";

const { listChatConversations } = vi.hoisted(() => ({
  listChatConversations: vi.fn(),
}));
vi.mock("@/utils/messaging/chat-read/store", () => ({ listChatConversations }));

const accounts = [
  { id: "box-a", email: "a@example.com", provider: "google" },
  { id: "box-b", email: "b@example.com", provider: "google" },
];

function conversation(
  overrides: Partial<StoredConversation> & { from?: string },
): StoredConversation {
  const { from = "them", ...rest } = overrides;
  return {
    id: "c1",
    connectionId: "conn",
    provider: "SLACK",
    workspaceId: "w",
    workspaceName: "Team",
    providerConversationId: "p1",
    name: "Sam",
    kind: "DM",
    lastMessageAt: new Date("2026-12-26T09:00:00Z"),
    unreadCount: 2,
    syncError: null,
    webUrl: null,
    providerUserId: "me",
    doneAt: null,
    lastMessage: {
      id: "m1",
      providerMessageId: "pm1",
      senderId: from,
      senderName: "Sam",
      sentAt: new Date("2026-12-26T09:00:00Z"),
      text: "can you look at this",
      permalink: null,
      threadId: null,
      isRead: false,
    },
    ...rest,
  } as StoredConversation;
}

describe("messages that need an answer", () => {
  beforeEach(() => {
    listChatConversations.mockReset();
  });

  it("keeps direct and group messages with something unread, newest not one's own", async () => {
    listChatConversations.mockImplementation(
      async ({ emailAccountId }: { emailAccountId: string }) =>
        emailAccountId === "box-a"
          ? [
              conversation({ id: "dm" }),
              conversation({ id: "group", kind: "GROUP_DM" }),
              conversation({ id: "channel", kind: "CHANNEL" }),
              conversation({ id: "read", unreadCount: 0 }),
              conversation({ id: "mine", from: "me" }),
            ]
          : [],
    );
    const { rows, total } = await loadUnansweredChats({
      accounts,
      logger: createTestLogger(),
    });
    expect(rows.map((row) => row.conversationId)).toEqual(["dm", "group"]);
    expect(total).toBe(2);
  });

  it("shows five, counts all, newest first, per mailbox", async () => {
    listChatConversations.mockImplementation(
      async ({ emailAccountId }: { emailAccountId: string }) =>
        Array.from({ length: 4 }, (_, i) =>
          conversation({
            id: `${emailAccountId}-${i}`,
            lastMessageAt: new Date(
              Date.UTC(
                2026,
                11,
                26,
                8,
                emailAccountId === "box-a" ? i : i + 10,
              ),
            ),
          }),
        ),
    );
    const { rows, total } = await loadUnansweredChats({
      accounts,
      logger: createTestLogger(),
    });
    expect(total).toBe(8);
    expect(rows).toHaveLength(5);
    expect(rows[0].emailAccountId).toBe("box-b");
    expect(listChatConversations).toHaveBeenCalledWith({
      emailAccountId: "box-a",
    });
  });

  it("a conversation whose last read failed makes its mailbox unreadable, not empty", async () => {
    listChatConversations.mockImplementation(
      async ({ emailAccountId }: { emailAccountId: string }) =>
        emailAccountId === "box-a"
          ? [
              conversation({
                id: "stale",
                unreadCount: 0,
                syncError: "token revoked",
              }),
            ]
          : [],
    );
    const { rows, failedAccountIds } = await loadUnansweredChats({
      accounts,
      logger: createTestLogger(),
    });
    expect(rows).toEqual([]);
    expect(failedAccountIds).toEqual(["box-a"]);
  });

  it("a failing mailbox is named, the other shows", async () => {
    listChatConversations.mockImplementation(
      async ({ emailAccountId }: { emailAccountId: string }) => {
        if (emailAccountId === "box-a") throw new Error("down");
        return [conversation({ id: "ok" })];
      },
    );
    const { rows, failedAccountIds } = await loadUnansweredChats({
      accounts,
      logger: createTestLogger(),
    });
    expect(rows.map((row) => row.conversationId)).toEqual(["ok"]);
    expect(failedAccountIds).toEqual(["box-a"]);
  });
});

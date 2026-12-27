import { beforeEach, describe, expect, it, vi } from "vitest";
import { createTestLogger } from "@/__tests__/helpers";
import type { MemoryChatReadPrisma } from "@/__tests__/helpers/memory-chat-read-prisma";
import { getConnectedEmailAccounts } from "@/utils/email/connected-accounts";
import prisma from "@/utils/prisma";
// The demo host's made-up answers must satisfy the same contract the server builds.
import { createMock } from "../../../../packages/raven-viewer/demo/mock.js";
import {
  viewerConversationPageSchema,
  viewerConversationStateSchema,
  viewerMessagesPageSchema,
} from "./mail-client-contract";
import {
  changeViewerConversation,
  loadViewerConversation,
  loadViewerMessages,
} from "./viewer-data";

vi.mock("server-only", () => ({}));
vi.mock("@/utils/email/connected-accounts");
vi.mock("@/utils/messaging/chat-read/config", () => ({
  isChatReadEnabled: () => true,
}));
vi.mock("@/utils/prisma", async () => {
  const { createMemoryChatReadPrisma } = await import(
    "@/__tests__/helpers/memory-chat-read-prisma"
  );
  return { default: createMemoryChatReadPrisma() };
});

const db = prisma as unknown as MemoryChatReadPrisma;
const permissions = {
  read: true,
  write: true,
  send: true,
  settingsUrl: "https://raven.test/settings",
};
const context = () => ({
  userId: "user",
  permissions,
  logger: createTestLogger(),
});

beforeEach(() => {
  db.__store.account = [{ id: "acc-1", provider: "google" }];
  db.__store.emailAccount = [
    {
      id: "a1",
      userId: "user",
      email: "me@example.test",
      name: null,
      accountId: "acc-1",
    },
  ];
  db.__store.chatReadConnection = [
    {
      id: "conn-1",
      emailAccountId: "a1",
      provider: "SLACK",
      isConnected: true,
      workspaceId: "T1",
      workspaceName: "Harbor",
      providerUserId: "U0",
    },
  ];
  db.__store.chatReadConversation = [
    {
      id: "conv-1",
      connectionId: "conn-1",
      providerConversationId: "C1",
      name: "Harbor team",
      kind: "CHANNEL",
      unreadCount: 1,
      syncError: null,
      webUrl: null,
      doneAt: null,
      lastMessageAt: new Date("2026-12-27T10:00:00Z"),
    },
  ];
  db.__store.chatReadMessage = [
    {
      id: "m1",
      connectionId: "conn-1",
      conversationId: "conv-1",
      providerMessageId: "pm-m1",
      senderId: "U1",
      senderName: "Dana",
      sentAt: new Date("2026-12-27T10:00:00Z"),
      text: "hello",
      permalink: null,
      threadId: null,
      isRead: false,
    },
  ];
  vi.mocked(getConnectedEmailAccounts).mockResolvedValue([
    { id: "a1", email: "me@example.test" },
  ] as never);
});

describe("the real loader answers satisfy the contract", () => {
  it("parses the Messages list, a conversation page and a change of state", async () => {
    const list = await loadViewerMessages({}, context());
    expect(() => viewerMessagesPageSchema.parse(list)).not.toThrow();
    const page = await loadViewerConversation(
      { emailAccountId: "a1", conversationId: "conv-1" },
      context(),
    );
    expect(() => viewerConversationPageSchema.parse(page)).not.toThrow();
    const state = await changeViewerConversation(
      { emailAccountId: "a1", conversationId: "conv-1", action: "read" },
      context(),
    );
    expect(() => viewerConversationStateSchema.parse(state)).not.toThrow();
  });
});

describe("the demo host's Messages answers satisfy the contract", () => {
  it("parses the list, a conversation page and a change of state", () => {
    const mock = createMock();
    const list = mock.call("viewer_messages", {}).structuredContent;
    expect(() => viewerMessagesPageSchema.parse(list)).not.toThrow();
    const page = mock.call("viewer_conversation", {
      emailAccountId: "acct-work",
      conversationId: "c1",
    }).structuredContent;
    expect(() => viewerConversationPageSchema.parse(page)).not.toThrow();
    const state = mock.call("viewer_conversation_action", {
      emailAccountId: "acct-work",
      conversationId: "c1",
      action: "done",
    }).structuredContent;
    expect(() => viewerConversationStateSchema.parse(state)).not.toThrow();
  });
});

import { beforeEach, describe, expect, it, vi } from "vitest";
import { createTestLogger } from "@/__tests__/helpers";
import type { MemoryChatReadPrisma } from "@/__tests__/helpers/memory-chat-read-prisma";
import prisma from "@/utils/prisma";
import {
  changeViewerConversation,
  loadViewerConversation,
  loadViewerMessages,
} from "./viewer-data";
import { answerSize, MAX_ANSWER_CHARS } from "./viewer-size";

vi.mock("server-only", () => ({}));
const chatConfig = vi.hoisted(() => ({ enabled: true }));
vi.mock("@/utils/messaging/chat-read/config", () => ({
  isChatReadEnabled: () => chatConfig.enabled,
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

function seed(provider: "SLACK" | "TEAMS" = "SLACK") {
  db.__store.account = [{ id: "acc-1", provider: "google" }];
  db.__store.emailAccount = [
    {
      id: "a1",
      userId: "user",
      email: "me@example.test",
      name: null,
      accountId: "acc-1",
    },
    {
      id: "a2",
      userId: "other",
      email: "other@example.test",
      name: null,
      accountId: "acc-1",
    },
  ];
  db.__store.chatReadConnection = [
    {
      id: "conn-1",
      emailAccountId: "a1",
      provider,
      isConnected: true,
      workspaceId: "T1",
      workspaceName: "Harbor workspace",
      providerUserId: "U0",
    },
  ];
  db.__store.chatReadConversation = [];
  db.__store.chatReadMessage = [];
}

function conversation(
  id: string,
  extra: Record<string, unknown> = {},
  messages: {
    id: string;
    text: string;
    sentAt: string;
    senderId?: string;
    senderName?: string;
  }[] = [],
) {
  db.__store.chatReadConversation.push({
    id,
    connectionId: "conn-1",
    providerConversationId: `P-${id}`,
    name: "Harbor team",
    kind: "CHANNEL",
    unreadCount: 0,
    syncError: null,
    webUrl: null,
    doneAt: null,
    lastMessageAt: messages.length ? new Date(messages[0].sentAt) : null,
    ...extra,
  });
  for (const message of messages)
    db.__store.chatReadMessage.push({
      id: message.id,
      connectionId: "conn-1",
      conversationId: id,
      providerMessageId: `pm-${message.id}`,
      senderId: message.senderId ?? "U1",
      senderName: message.senderName ?? "Dana",
      sentAt: new Date(message.sentAt),
      text: message.text,
      permalink: null,
      threadId: null,
      isRead: false,
    });
}

const read = (args: Record<string, unknown> = {}) =>
  loadViewerConversation(
    { emailAccountId: "a1", conversationId: "conv-1", ...args } as never,
    context(),
  );
const change = (action: string, args: Record<string, unknown> = {}) =>
  changeViewerConversation(
    {
      emailAccountId: "a1",
      conversationId: "conv-1",
      action,
      ...args,
    } as never,
    context(),
  );

describe("loadViewerConversation", () => {
  beforeEach(() => {
    chatConfig.enabled = true;
    seed();
  });

  it("reads one page in reading order with sender, time, parts and own mark, changing nothing", async () => {
    conversation("conv-1", { unreadCount: 1 }, [
      {
        id: "m2",
        text: "second",
        sentAt: "2026-12-27T10:01:00Z",
        senderId: "U0",
      },
      { id: "m1", text: "first", sentAt: "2026-12-27T10:00:00Z" },
    ]);
    const page = await read();
    expect(page.status).toBe("ok");
    expect(page.name).toBe("Harbor team");
    expect(page.provider).toBe("SLACK");
    expect(page.messages.map((message) => message.id)).toEqual(["m1", "m2"]);
    expect(page.messages[0].sender).toBe("Dana");
    expect(page.messages[0].isOwn).toBe(false);
    expect(page.messages[1].isOwn).toBe(true);
    expect(page.messages[0].parts).toEqual([{ type: "text", text: "first" }]);
    expect(page.unread).toBe(true);
    // Reading changes nothing: the messages stay unread.
    expect(
      db.__store.chatReadMessage.every((message) => message.isRead === false),
    ).toBe(true);
  });

  it("keeps a labelled Slack link's address and shows its label", async () => {
    conversation("conv-1", {}, [
      {
        id: "m1",
        text: "see <https://a.test/x|plan>",
        sentAt: "2026-12-27T10:00:00Z",
      },
    ]);
    const page = await read();
    const link = page.messages[0].parts.find((part) => part.type === "link");
    expect(link).toEqual({
      type: "link",
      text: "plan",
      href: "https://a.test/x",
    });
  });

  it("cleans invisible characters from text, sender and name, and resolves mentions", async () => {
    db.__store.chatReadMessage.push({
      id: "remembered",
      connectionId: "conn-1",
      conversationId: "conv-1",
      providerMessageId: "pm-remembered",
      senderId: "U1",
      senderName: "Dana",
      sentAt: new Date("2026-12-20T10:00:00Z"),
      text: "hi",
      permalink: null,
      threadId: null,
      isRead: true,
    });
    conversation("conv-1", { name: "Har\u200Bbor\u202E team" }, [
      {
        id: "m1",
        text: "ping <@U1> at\u200B noon\u2060",
        sentAt: "2026-12-27T10:00:00Z",
        senderName: "Da\u200Bna",
      },
    ]);
    const page = await read();
    const json = JSON.stringify(page);
    expect(json).not.toMatch(/[\u200B\u2060\u202E]/);
    expect(json).not.toContain("<@U1>");
    expect(page.name).toBe("Harbor team");
    const ping = page.messages.find((message) => message.id === "m1");
    expect(ping?.sender).toBe("Dana");
    expect(ping?.parts.map((part) => part.text).join("")).toContain("Dana");
  });

  it("pages to older messages with a time and id cursor", async () => {
    conversation("conv-1", {}, [
      { id: "m3", text: "three", sentAt: "2026-12-27T10:02:00Z" },
      { id: "m2", text: "two", sentAt: "2026-12-27T10:01:00Z" },
      { id: "m1", text: "one", sentAt: "2026-12-27T10:00:00Z" },
    ]);
    const newest = await read();
    expect(newest.messages).toHaveLength(3);
    expect(newest.hasOlder).toBe(false);
    const older = await read({
      before: "2026-12-27T10:01:00.000Z",
      beforeId: "m2",
    });
    expect(older.messages.map((message) => message.id)).toEqual(["m1"]);
  });

  it("refuses half a cursor", async () => {
    conversation("conv-1", {}, [
      { id: "m1", text: "one", sentAt: "2026-12-27T10:00:00Z" },
    ]);
    await expect(read({ before: "2026-12-27T10:00:00Z" })).rejects.toThrow(
      /cursor/i,
    );
    await expect(read({ beforeId: "m1" })).rejects.toThrow(/cursor/i);
    await expect(
      read({ before: "not-a-date", beforeId: "m1" }),
    ).rejects.toThrow();
  });

  it("answers not available for another person's mailbox, conversation, an unknown one or an unlinked chat", async () => {
    conversation("conv-1", {}, [
      { id: "m1", text: "secret", sentAt: "2026-12-27T10:00:00Z" },
    ]);
    expect((await read({ emailAccountId: "a2" })).status).toBe("notAvailable");
    expect((await read({ conversationId: "unknown" })).status).toBe(
      "notAvailable",
    );
    db.__store.chatReadConnection[0].isConnected = false;
    expect((await read()).status).toBe("notAvailable");
  });

  it("says chats are off and reads nothing", async () => {
    chatConfig.enabled = false;
    conversation("conv-1", {}, [
      { id: "m1", text: "secret", sentAt: "2026-12-27T10:00:00Z" },
    ]);
    const page = await read();
    expect(page.status).toBe("chatsOff");
    expect(page.messages).toEqual([]);
  });

  it("gives the answer address only for https on app.slack.com or teams.microsoft.com", async () => {
    seed("TEAMS");
    conversation("conv-1", { webUrl: "https://teams.microsoft.com/l/chat/1" }, [
      { id: "m1", text: "hi", sentAt: "2026-12-27T10:00:00Z" },
    ]);
    expect((await read()).answerUrl).toBe(
      "https://teams.microsoft.com/l/chat/1",
    );
    for (const url of [
      "https://evil.test/chat",
      "http://teams.microsoft.com/l/chat/1",
      "https://app.slack.com.example.test/client/T1/C1",
    ]) {
      db.__store.chatReadConversation[0].webUrl = url;
      expect((await read()).answerUrl).toBeNull();
    }
  });

  it("builds a Slack answer address on app.slack.com", async () => {
    conversation("conv-1", {}, [
      { id: "m1", text: "hi", sentAt: "2026-12-27T10:00:00Z" },
    ]);
    expect((await read()).answerUrl).toBe(
      "https://app.slack.com/client/T1/P-conv-1",
    );
  });

  it("shows the sync error and keeps stored messages", async () => {
    conversation("conv-1", { syncError: "rate limited" }, [
      { id: "m1", text: "stored", sentAt: "2026-12-27T10:00:00Z" },
    ]);
    const page = await read();
    expect(page.syncError).toBe("rate limited");
    expect(page.messages).toHaveLength(1);
  });

  it("keeps the newest 30 of 31 long messages under the answer limit, with the cursor and cut mark", async () => {
    for (const text of ["x".repeat(40_000), "*a*".repeat(13_333)]) {
      seed();
      const messages = Array.from({ length: 31 }, (_, index) => ({
        id: `m${index}`,
        text,
        sentAt: new Date(Date.UTC(2026, 11, 27, 10, 0, index)).toISOString(),
      }));
      conversation("conv-1", {}, messages);
      const page = await read();
      expect(page.messages).toHaveLength(30);
      expect(page.messages[0].id).toBe("m1");
      expect(page.messages.at(-1)?.id).toBe("m30");
      expect(page.older).not.toBeNull();
      expect(page.cut).toBe(true);
      expect(answerSize(page)).toBeLessThan(MAX_ANSWER_CHARS);
    }
  });
});

describe("changeViewerConversation", () => {
  beforeEach(() => {
    chatConfig.enabled = true;
    seed();
  });

  it("marks read, unread, done and restore, answering the state after each", async () => {
    conversation("conv-1", { unreadCount: 1 }, [
      { id: "m1", text: "hi", sentAt: "2026-12-27T10:00:00Z" },
    ]);
    expect(await change("read")).toMatchObject({ status: "ok", unread: false });
    expect(await change("unread")).toMatchObject({
      status: "ok",
      unread: true,
    });
    expect(await change("done")).toMatchObject({ status: "ok", isDone: true });
    expect(await change("restore")).toMatchObject({
      status: "ok",
      isDone: false,
    });
  });

  it("changes nothing for another person's mailbox or an unknown conversation", async () => {
    conversation("conv-1", { unreadCount: 1 }, [
      { id: "m1", text: "hi", sentAt: "2026-12-27T10:00:00Z" },
    ]);
    expect((await change("done", { emailAccountId: "a2" })).status).toBe(
      "notAvailable",
    );
    expect((await change("done", { conversationId: "unknown" })).status).toBe(
      "notAvailable",
    );
    expect(db.__store.chatReadConversation[0].doneAt).toBeNull();
  });

  it("says chats are off and changes nothing", async () => {
    chatConfig.enabled = false;
    conversation("conv-1", { unreadCount: 1 }, [
      { id: "m1", text: "hi", sentAt: "2026-12-27T10:00:00Z" },
    ]);
    expect((await change("done")).status).toBe("chatsOff");
    expect(db.__store.chatReadConversation[0].doneAt).toBeNull();
  });

  it("leaves a conversation of only own messages read when marked unread", async () => {
    conversation("conv-1", { unreadCount: 0 }, [
      {
        id: "m1",
        text: "mine",
        sentAt: "2026-12-27T10:00:00Z",
        senderId: "U0",
      },
    ]);
    const state = await change("unread");
    expect(state.status).toBe("ok");
    expect(state.unread).toBe(false);
  });
});

describe("the Messages list size", () => {
  beforeEach(() => {
    chatConfig.enabled = true;
    seed();
  });

  it("shortens long list lines so the answer stays under the limit", async () => {
    const messages = Array.from({ length: 40 }, (_, index) => ({
      id: `m${index}`,
      text: "y".repeat(5000),
      sentAt: new Date(Date.UTC(2026, 11, 27, 10, 0, index)).toISOString(),
    }));
    conversation("conv-1", {}, messages);
    const page = await loadViewerMessages({ limit: 50 }, context());
    expect(answerSize(page)).toBeLessThan(MAX_ANSWER_CHARS);
  });
});

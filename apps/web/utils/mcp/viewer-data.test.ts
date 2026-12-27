import { beforeEach, describe, expect, it, vi } from "vitest";
import { createTestLogger } from "@/__tests__/helpers";
import type { MemoryChatReadPrisma } from "@/__tests__/helpers/memory-chat-read-prisma";
import { getConnectedEmailAccounts } from "@/utils/email/connected-accounts";
import { createDriveShare } from "@/utils/mcp/drive-shares";
import { downloadDriveFile } from "@/utils/mcp/drive-read";
import { createMcpEmailProvider } from "@/utils/mcp/mailbox-budget";
import prisma from "@/utils/prisma";
import {
  FILE_CHUNK_BYTES,
  loadViewerFileChunk,
  loadViewerInbox,
  loadViewerMessages,
  shareViewerFile,
} from "./viewer-data";
import { fitToLimit, MAX_ANSWER_CHARS } from "./viewer-size";

vi.mock("server-only", () => ({}));
vi.mock("@/utils/email/connected-accounts");
vi.mock("@/utils/mcp/mailbox-budget");
vi.mock("@/utils/mcp/drive-read");
vi.mock("@/utils/mcp/drive-shares", () => ({
  createDriveShare: vi.fn(),
  shareExpiryOptions: () => ({
    defaultDate: "2027-01-10",
    maxDate: "2027-03-27",
  }),
}));
vi.mock("@/utils/mcp/drive-folders", () => ({
  listDriveFilesForMcp: vi.fn(),
  listDriveSpacesForMcp: vi.fn(),
}));
vi.mock("@/utils/mcp/storage-search", () => ({
  searchStorageFilesForMcp: vi.fn(),
}));
vi.mock("@/utils/projects/read", () => ({ listProjectsFor: vi.fn() }));
vi.mock("@/utils/today/meetings", () => ({ loadMeetings: vi.fn() }));
vi.mock("@/utils/today/waiting", () => ({ loadWaitingThreads: vi.fn() }));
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

/** One person, one mailbox, one Slack connection; conversations and messages as asked. */
function seedChatStore() {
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
      workspaceName: "Harbor workspace",
      providerUserId: "U0",
    },
  ];
  db.__store.chatReadConversation = [];
  db.__store.chatReadMessage = [];
}

function seedConversation(
  id: string,
  name: string,
  messages: { id: string; text: string; sentAt: string; senderId?: string }[],
  extra: Record<string, unknown> = {},
) {
  db.__store.chatReadConversation.push({
    id,
    connectionId: "conn-1",
    providerConversationId: `P-${id}`,
    name,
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
      senderName: "Dana",
      sentAt: new Date(message.sentAt),
      text: message.text,
      permalink: null,
      threadId: null,
      isRead: false,
    });
}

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

function thread(id: string, date: string, read = true) {
  return {
    id,
    messages: [
      {
        id: `${id}-m`,
        threadId: id,
        subject: `Subject ${id}`,
        snippet: "Short text",
        date,
        headers: {
          from: "Alex <alex@example.test>",
          to: "me@example.test",
          subject: `Subject ${id}`,
          date,
        },
        labelIds: read ? [] : ["UNREAD"],
        inline: [],
      },
    ],
    snippet: "Short text",
  };
}

describe("loadViewerInbox", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(getConnectedEmailAccounts).mockResolvedValue([
      {
        id: "a1",
        email: "one@example.test",
        name: null,
        image: null,
        provider: "google",
      },
      {
        id: "a2",
        email: "two@example.test",
        name: null,
        image: null,
        provider: "microsoft",
      },
      {
        id: "a3",
        email: "three@example.test",
        name: null,
        image: null,
        provider: "google",
      },
    ] as never);
  });

  it("puts all mailboxes in one list, newest first, each with its mailbox", async () => {
    vi.mocked(createMcpEmailProvider).mockImplementation((async ({
      emailAccountId,
    }: {
      emailAccountId: string;
    }) => ({
      getThreadsWithQuery: async () =>
        emailAccountId === "a1"
          ? {
              threads: [thread("t-old", "2026-12-20T10:00:00Z")],
              nextPageToken: "more-a1",
            }
          : emailAccountId === "a2"
            ? { threads: [thread("t-new", "2026-12-26T10:00:00Z")] }
            : (() => {
                throw new Error("boom");
              })(),
    })) as never);

    const page = await loadViewerInbox({}, context());
    expect(page.threads.map((item) => [item.id, item.mailbox])).toEqual([
      ["t-new", "two@example.test"],
      ["t-old", "one@example.test"],
    ]);
    expect(page.pageTokens).toEqual({ a1: "more-a1" });
    expect(page.failedAccounts).toEqual(["three@example.test"]);
    expect(page.accounts).toHaveLength(3);
  });

  it("asks only the mailboxes that have more when given page tokens", async () => {
    const asked: string[] = [];
    vi.mocked(createMcpEmailProvider).mockImplementation((async ({
      emailAccountId,
    }: {
      emailAccountId: string;
    }) => {
      asked.push(emailAccountId);
      return { getThreadsWithQuery: async () => ({ threads: [] }) };
    }) as never);
    await loadViewerInbox({ pageTokens: { a1: "more-a1" } }, context());
    expect(asked).toEqual(["a1"]);
  });
});

describe("loadViewerInbox with the dates providers give", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(getConnectedEmailAccounts).mockResolvedValue([
      {
        id: "a1",
        email: "one@example.test",
        name: null,
        image: null,
        provider: "google",
      },
      {
        id: "a2",
        email: "two@example.test",
        name: null,
        image: null,
        provider: "microsoft",
      },
    ] as never);
  });

  it("sorts Date headers and ISO dates by time, newest first", async () => {
    vi.mocked(createMcpEmailProvider).mockImplementation((async ({
      emailAccountId,
    }: {
      emailAccountId: string;
    }) => ({
      getThreadsWithQuery: async () => ({
        threads:
          emailAccountId === "a1"
            ? [
                thread("gmail-tue", "Tue, 22 Dec 2026 10:00:00 +0000"),
                thread("gmail-sat", "Sat, 26 Dec 2026 10:00:00 +0000"),
              ]
            : [thread("graph-sun", "2026-12-27T08:00:00Z")],
      }),
    })) as never);
    const page = await loadViewerInbox({}, context());
    expect(page.threads.map((item) => item.id)).toEqual([
      "graph-sun",
      "gmail-sat",
      "gmail-tue",
    ]);
    expect(page.threads[1].date).toBe("2026-12-26T10:00:00.000Z");
  });

  it("keeps the page token of a mailbox that did not answer, and says which", async () => {
    vi.mocked(createMcpEmailProvider).mockImplementation((async ({
      emailAccountId,
    }: {
      emailAccountId: string;
    }) => ({
      getThreadsWithQuery: async () => {
        if (emailAccountId === "a1") throw new Error("busy");
        return {
          threads: [thread("t", "2026-12-26T10:00:00Z")],
          nextPageToken: "next-a2",
        };
      },
    })) as never);
    const page = await loadViewerInbox(
      { pageTokens: { a1: "keep-a1", a2: "page-a2" } },
      context(),
    );
    expect(page.pageTokens).toEqual({ a1: "keep-a1", a2: "next-a2" });
    expect(page.failedAccounts).toEqual(["one@example.test"]);
  });

  it("asks every mailbox for the same share, so a token continues where its page ended", async () => {
    const sizes: number[] = [];
    vi.mocked(createMcpEmailProvider).mockImplementation((async () => ({
      getThreadsWithQuery: async ({ maxResults }: { maxResults: number }) => {
        sizes.push(maxResults);
        return { threads: [] };
      },
    })) as never);
    await loadViewerInbox({}, context());
    expect(sizes).toEqual([25, 25]);
  });
});

describe("loadViewerFileChunk", () => {
  beforeEach(() => vi.clearAllMocks());

  it("gives a file in pieces whose text stays under 100,000 characters", async () => {
    const content = Buffer.alloc(2 * FILE_CHUNK_BYTES + 100, 7);
    vi.mocked(downloadDriveFile).mockResolvedValue({
      content,
      file: {
        id: "f1",
        name: "plan.pdf",
        mimeType: "application/pdf",
        size: content.length,
      },
    } as never);
    const args = { emailAccountId: "a1", itemId: "f1" };
    const first = await loadViewerFileChunk(args, context());
    expect(first.done).toBe(false);
    expect(JSON.stringify(first).length).toBeLessThan(95_000);
    const last = await loadViewerFileChunk(
      { ...args, offset: 2 * FILE_CHUNK_BYTES },
      context(),
    );
    expect(last.done).toBe(true);
    expect(Buffer.from(last.dataBase64, "base64")).toHaveLength(100);
    // The file was fetched once for all its pieces.
    expect(downloadDriveFile).toHaveBeenCalledTimes(1);
    expect(vi.mocked(downloadDriveFile).mock.calls[0][0]).toMatchObject({
      maxBytes: 3 * 1024 * 1024,
    });
  });
});

describe("shareViewerFile", () => {
  it("makes the link with the default end date", async () => {
    vi.mocked(createDriveShare).mockResolvedValue({
      shareId: "s1",
      url: "https://share.test/s1",
      expiresAt: "2027-01-10T23:59:59.999Z",
    } as never);
    const link = await shareViewerFile(
      { emailAccountId: "a1", itemId: "f1" },
      context(),
    );
    expect(link).toEqual({
      url: "https://share.test/s1",
      expiresAt: "2027-01-10T23:59:59.999Z",
    });
    expect(vi.mocked(createDriveShare).mock.calls[0][0]).toMatchObject({
      expiresAt: "2027-01-10",
    });
  });
});

describe("answers of the viewer", () => {
  it("stay under 100,000 characters even for a very long mail", () => {
    const answer = fitToLimit({
      messages: [
        { html: "<p>x</p>".repeat(60_000), body: "y".repeat(200_000) },
      ],
    });
    expect(JSON.stringify(answer.value).length).toBeLessThan(
      MAX_ANSWER_CHARS + 1,
    );
  });
});

describe("loadViewerMessages", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    chatConfig.enabled = true;
    seedChatStore();
    vi.mocked(getConnectedEmailAccounts).mockResolvedValue([
      { id: "a1", email: "me@example.test" },
    ] as never);
  });

  it("gives one row per conversation when a search matches two of its messages", async () => {
    seedConversation(
      "conv-1",
      "Har\u200Bbor\u202E team",
      [
        {
          id: "m2",
          text: "Meet at\u200B noon\u2060.",
          sentAt: "2026-12-27T10:00:00Z",
        },
        {
          id: "m1",
          text: "The noon plan is ready.",
          sentAt: "2026-12-26T10:00:00Z",
        },
      ],
      { unreadCount: 1 },
    );
    const page = await loadViewerMessages({ query: "noon" }, context());
    expect(page.rows).toHaveLength(1);
    expect(page.rows[0].id).toBe("conv-1");
    expect(page.rows[0].title).toBe("Harbor team");
    expect(page.rows[0].detail).not.toMatch(/[\u200B\u2060\u202E]/);
    expect(page.rows[0].detail).toContain("noon");
    expect(page.rows[0].unread).toBe(true);
    expect(page.rows[0].emailAccountId).toBe("a1");
    expect(page.rows[0].link).toBe("/mail/chats?conversationId=conv-1");
    expect(page.status).toBe("ok");
  });

  it("lists conversations newest first, leaves done ones out, and marks the unread", async () => {
    seedConversation("conv-old", "Older", [
      { id: "o1", text: "hello", sentAt: "2026-12-25T10:00:00Z" },
    ]);
    seedConversation(
      "conv-new",
      "Newer",
      [{ id: "n1", text: "hi", sentAt: "2026-12-27T10:00:00Z" }],
      { unreadCount: 2 },
    );
    seedConversation(
      "conv-done",
      "Done one",
      [{ id: "d1", text: "finished", sentAt: "2026-12-28T10:00:00Z" }],
      { doneAt: new Date("2026-12-28T11:00:00Z") },
    );
    const page = await loadViewerMessages({}, context());
    expect(page.rows.map((row) => row.id)).toEqual(["conv-new", "conv-old"]);
    expect(page.rows[0].unread).toBe(true);
    expect(page.rows[1].unread).toBe(false);
    expect(page.status).toBe("ok");
  });

  it("says chats are off and reads nothing", async () => {
    chatConfig.enabled = false;
    seedConversation("conv-1", "Harbor", [
      { id: "m1", text: "hello", sentAt: "2026-12-27T10:00:00Z" },
    ]);
    const page = await loadViewerMessages({}, context());
    expect(page.status).toBe("chatsOff");
    expect(page.rows).toEqual([]);
  });

  it("says no chat is linked only when every mailbox answered", async () => {
    db.__store.chatReadConnection = [];
    const page = await loadViewerMessages({}, context());
    expect(page.status).toBe("noChatLinked");
    expect(page.rows).toEqual([]);
  });

  it("names a mailbox that could not be read and keeps the others", async () => {
    vi.mocked(getConnectedEmailAccounts).mockResolvedValue([
      { id: "a1", email: "me@example.test" },
      { id: "a2", email: "two@example.test" },
    ] as never);
    seedConversation("conv-1", "Harbor", [
      { id: "m1", text: "hello", sentAt: "2026-12-27T10:00:00Z" },
    ]);
    // a2 has no connection rows of its own; make its read fail by breaking its account row.
    db.__store.chatReadConnection.push({
      id: "conn-2",
      emailAccountId: "a2",
      provider: "TEAMS",
      isConnected: true,
      workspaceId: "W2",
      workspaceName: null,
      providerUserId: null,
    });
    const original = db.chatReadConversation.findMany;
    db.chatReadConversation.findMany = (async (args: {
      where?: { connectionId?: { in?: string[] } };
    }) => {
      if (args.where?.connectionId?.in?.includes("conn-2"))
        throw new Error("boom");
      return original(args);
    }) as typeof original;
    const page = await loadViewerMessages({}, context());
    db.chatReadConversation.findMany = original;
    expect(page.failedAccounts).toEqual(["two@example.test"]);
    expect(page.rows.map((row) => row.id)).toEqual(["conv-1"]);
    expect(page.status).toBe("ok");
  });

  it("fails when every mailbox fails", async () => {
    const original = db.chatReadConversation.findMany;
    db.chatReadConversation.findMany = (async () => {
      throw new Error("boom");
    }) as typeof original;
    await expect(loadViewerMessages({}, context())).rejects.toThrow();
    db.chatReadConversation.findMany = original;
  });

  it("says when a search returned all 50 hits of a mailbox", async () => {
    const messages = Array.from({ length: 50 }, (_, index) => ({
      id: `m${index}`,
      text: `noon ${index}`,
      sentAt: new Date(Date.UTC(2026, 11, 27, 10, 0, index)).toISOString(),
    }));
    seedConversation("conv-1", "Harbor", messages);
    const page = await loadViewerMessages({ query: "noon" }, context());
    expect(page.moreMatches).toBe(true);
    expect(page.rows).toHaveLength(1);
  });
});

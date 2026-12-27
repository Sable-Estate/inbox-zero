import { beforeEach, describe, expect, it, vi } from "vitest";
import { createTestLogger } from "@/__tests__/helpers";
import { getConnectedEmailAccounts } from "@/utils/email/connected-accounts";
import { createDriveShare } from "@/utils/mcp/drive-shares";
import { downloadDriveFile } from "@/utils/mcp/drive-read";
import { searchChatsForMcp } from "@/utils/mcp/chat-tools";
import { createMcpEmailProvider } from "@/utils/mcp/mailbox-budget";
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
vi.mock("@/utils/mcp/chat-tools", () => ({ searchChatsForMcp: vi.fn() }));
vi.mock("@/utils/projects/read", () => ({ listProjectsFor: vi.fn() }));
vi.mock("@/utils/today/meetings", () => ({ loadMeetings: vi.fn() }));
vi.mock("@/utils/today/waiting", () => ({ loadWaitingThreads: vi.fn() }));
vi.mock("@/utils/messaging/chat-read/config", () => ({
  isChatReadEnabled: () => true,
}));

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
  it("shows the text of a chat as it reads, without characters that draw nothing", async () => {
    vi.mocked(getConnectedEmailAccounts).mockResolvedValue([
      { id: "a1", email: "me@example.test" },
    ] as never);
    vi.mocked(searchChatsForMcp).mockResolvedValue({
      emailAccountId: "a1",
      messages: [
        {
          id: "c1",
          conversationId: "conv-1",
          conversationName: "Har\u200Bbor\u202E team",
          senderName: null,
          sentAt: "2026-12-27T10:00:00Z",
          text: "Meet at\u200B noon\u2060.",
        },
      ],
    } as never);
    const page = await loadViewerMessages({}, context());
    expect(page.rows[0].title).toBe("Harbor team");
    expect(page.rows[0].detail).not.toMatch(/[\u200B\u2060\u202E]/);
  });
});

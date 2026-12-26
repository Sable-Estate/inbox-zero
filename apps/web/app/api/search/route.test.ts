import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createTestLogger } from "@/__tests__/helpers";
import prisma from "@/utils/__mocks__/prisma";
import type { ParsedMessage } from "@/utils/types";

vi.mock("server-only", () => ({}));
vi.mock("@/utils/auth", () => ({
  auth: vi.fn(),
}));
vi.mock("@/utils/prisma");
vi.mock("@/utils/email/provider", () => ({
  createEmailProvider: vi.fn(),
}));
vi.mock("@/utils/mcp/account-selection", () => ({
  listMcpEmailAccounts: vi.fn(),
  resolveMcpEmailAccount: vi.fn(),
}));
vi.mock("@/utils/messaging/chat-read/config", () => ({
  isChatReadEnabled: vi.fn(() => true),
}));
vi.mock("@/utils/messaging/chat-read/store", () => ({
  searchChatMessages: vi.fn(),
}));
vi.mock("@/utils/storage-ledger/search", () => ({
  searchStorageFiles: vi.fn(),
}));
vi.mock("@/utils/redis", () => ({ redis: { eval: vi.fn() } }));
vi.mock("@/utils/redis/email-provider-rate-limit", () => ({
  isEmailProviderRateLimitRedisConfigured: vi.fn(() => true),
  getEmailProviderRateLimitStateFromRedis: vi.fn().mockResolvedValue(null),
  setEmailProviderRateLimitStateInRedis: vi.fn(),
}));

import { auth } from "@/utils/auth";
import { createEmailProvider } from "@/utils/email/provider";
import {
  listMcpEmailAccounts,
  resolveMcpEmailAccount,
} from "@/utils/mcp/account-selection";
import { searchEverythingForMcp } from "@/utils/mcp/search-everything-tool";
import { isChatReadEnabled } from "@/utils/messaging/chat-read/config";
import { searchChatMessages } from "@/utils/messaging/chat-read/store";
import { redis } from "@/utils/redis";
import {
  getEmailProviderRateLimitStateFromRedis,
  isEmailProviderRateLimitRedisConfigured,
} from "@/utils/redis/email-provider-rate-limit";
import { searchStorageFiles } from "@/utils/storage-ledger/search";
import { GET, type SearchStreamLine } from "./route";

const logger = createTestLogger();

const workAccount = {
  id: "acc_work",
  email: "work@acme.example",
  name: "Work",
  provider: "google",
};

const homeAccount = {
  id: "acc_home",
  email: "home@outlook.example",
  name: "Home",
  provider: "microsoft",
};

const routeContext = { params: Promise.resolve({}) };

function makeMessage(overrides: Partial<ParsedMessage> = {}): ParsedMessage {
  return {
    id: "msg-1",
    threadId: "thread-1",
    snippet: "Harbor lease attached",
    historyId: "",
    inline: [],
    subject: "Harbor lease",
    date: "2026-03-10T10:00:00.000Z",
    internalDate: String(Date.parse("2026-03-10T10:00:00.000Z")),
    labelIds: ["INBOX"],
    headers: {
      from: "Alice <alice@example.com>",
      to: "work@acme.example",
      subject: "Harbor lease",
      date: "2026-03-10T10:00:00.000Z",
      "message-id": "<shared-1@example.com>",
    },
    ...overrides,
  };
}

describe("GET /api/search", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(auth).mockResolvedValue({
      user: { id: "user_1" },
      session: {},
    } as never);
    vi.mocked(isChatReadEnabled).mockReturnValue(true);
    vi.mocked(listMcpEmailAccounts).mockResolvedValue([
      workAccount,
      homeAccount,
    ]);
    vi.mocked(resolveMcpEmailAccount).mockImplementation(
      async ({ userId, emailAccountId }) => {
        if (userId !== "user_1") {
          throw new Error(
            "Email account not found for the authenticated user.",
          );
        }
        return emailAccountId === workAccount.id ? workAccount : homeAccount;
      },
    );
    prisma.chatReadConnection.findMany.mockResolvedValue([
      {
        id: "conn_slack",
        emailAccountId: workAccount.id,
        provider: "SLACK",
        isConnected: true,
        workspaceName: "Acme",
      },
    ] as never);
    vi.mocked(searchChatMessages).mockResolvedValue([]);
    vi.mocked(searchStorageFiles).mockResolvedValue({
      files: [],
      nextCursor: undefined,
      sources: [],
    });
    vi.mocked(isEmailProviderRateLimitRedisConfigured).mockReturnValue(true);
    vi.mocked(redis.eval).mockResolvedValue(0);
    vi.mocked(getEmailProviderRateLimitStateFromRedis).mockResolvedValue(null);
  });

  it("answers 401 without a session and reads nothing", async () => {
    vi.mocked(auth).mockResolvedValue(null);

    const response = await GET(
      new NextRequest("http://localhost/api/search?text=harbor"),
      routeContext,
    );

    expect(response.status).toBe(401);
    expect(listMcpEmailAccounts).not.toHaveBeenCalled();
    expect(createEmailProvider).not.toHaveBeenCalled();
    expect(searchChatMessages).not.toHaveBeenCalled();
    expect(searchStorageFiles).not.toHaveBeenCalled();
  });

  it("rejects invalid query parameters with 400", async () => {
    const badDate = await GET(
      new NextRequest(
        "http://localhost/api/search?text=harbor&from=not-a-date",
      ),
      routeContext,
    );
    expect(badDate.status).toBe(400);

    const badSource = await GET(
      new NextRequest("http://localhost/api/search?text=harbor&sources=bogus"),
      routeContext,
    );
    expect(badSource.status).toBe(400);

    const badLimit = await GET(
      new NextRequest("http://localhost/api/search?text=harbor&limit=0"),
      routeContext,
    );
    expect(badLimit.status).toBe(400);

    const bareYear = await GET(
      new NextRequest("http://localhost/api/search?text=harbor&from=2026"),
      routeContext,
    );
    expect(bareYear.status).toBe(400);

    const yearMonth = await GET(
      new NextRequest("http://localhost/api/search?text=harbor&to=2026-03"),
      routeContext,
    );
    expect(yearMonth.status).toBe(400);
  });

  it("streams one JSON line per source as each becomes ready and a final line with totals", async () => {
    let resolveHome!: (value: { messages: ParsedMessage[] }) => void;
    const homeStarted = new Promise<void>((resolve) => {
      vi.mocked(createEmailProvider).mockImplementation(
        async ({ emailAccountId }) => {
          if (emailAccountId === workAccount.id) {
            return {
              searchMessages: vi.fn().mockResolvedValue({
                messages: [
                  makeMessage({
                    id: "work-1",
                    headers: {
                      from: "Alice <alice@example.com>",
                      to: "work@acme.example",
                      subject: "Work copy",
                      date: "2026-03-10T10:00:00.000Z",
                      "message-id": "<work-1@example.com>",
                    },
                  }),
                ],
              }),
            } as never;
          }
          return {
            searchMessages: vi.fn().mockImplementation(
              () =>
                new Promise<{ messages: ParsedMessage[] }>((resolveSearch) => {
                  resolveHome = resolveSearch;
                  resolve();
                }),
            ),
          } as never;
        },
      );
    });

    const response = await GET(
      new NextRequest(
        "http://localhost/api/search?text=harbor&sources=mail,files",
      ),
      routeContext,
    );

    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain(
      "application/x-ndjson",
    );

    const reader = response.body!.getReader();
    const decoder = new TextDecoder();
    const receivedBeforeHome: SearchStreamLine[] = [];

    await homeStarted;
    // Fast sources (work mail + files) arrive before home resolves.
    while (receivedBeforeHome.length < 2) {
      const chunk = await reader.read();
      expect(chunk.done).toBe(false);
      for (const line of decoder
        .decode(chunk.value, { stream: true })
        .split("\n")
        .filter(Boolean)) {
        receivedBeforeHome.push(JSON.parse(line) as SearchStreamLine);
      }
    }

    expect(receivedBeforeHome.every((line) => line.type === "source")).toBe(
      true,
    );
    expect(
      receivedBeforeHome
        .map((line) => (line.type === "source" ? line.source.id : ""))
        .sort(),
    ).toEqual(["files", "mail:acc_work"]);

    resolveHome({ messages: [] });

    const remaining: SearchStreamLine[] = [];
    let buffer = "";
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) break;
      buffer += decoder.decode(chunk.value, { stream: true });
    }
    buffer += decoder.decode();
    for (const line of buffer.split("\n").filter(Boolean)) {
      remaining.push(JSON.parse(line) as SearchStreamLine);
    }

    const allLines = [...receivedBeforeHome, ...remaining];
    // 3 sources (2 mailboxes + files) + 1 final done line = 4 lines
    expect(allLines).toHaveLength(4);
    expect(allLines.slice(0, 3).every((line) => line.type === "source")).toBe(
      true,
    );
    const last = allLines.at(-1);
    expect(last).toEqual({
      type: "done",
      items: [expect.objectContaining({ kind: "email", id: "work-1" })],
      sources: expect.arrayContaining([
        expect.objectContaining({ id: "mail:acc_work", state: "ok", count: 1 }),
        expect.objectContaining({ id: "mail:acc_home", state: "ok", count: 0 }),
        expect.objectContaining({ id: "files", state: "ok", count: 0 }),
      ]),
      totals: {
        totalItems: 1,
        sourcesTotal: 3,
        sourcesDone: 3,
        sourcesOk: 3,
        hasMore: false,
      },
    });
  });

  it("asks every mailbox for metadata only on the person's own screen", async () => {
    const workSearch = vi.fn().mockResolvedValue({ messages: [] });
    const homeSearch = vi.fn().mockResolvedValue({ messages: [] });
    vi.mocked(createEmailProvider).mockImplementation(
      async ({ emailAccountId }) =>
        ({
          searchMessages:
            emailAccountId === workAccount.id ? workSearch : homeSearch,
        }) as never,
    );

    const response = await GET(
      new NextRequest("http://localhost/api/search?text=harbor&sources=mail"),
      routeContext,
    );
    await readNdjson(response);

    expect(workSearch).toHaveBeenCalledWith(
      expect.objectContaining({ format: "metadata" }),
    );
    expect(homeSearch).toHaveBeenCalledWith(
      expect.objectContaining({ format: "metadata" }),
    );
  });

  it("charges no AI budget for the person's own screen", async () => {
    vi.mocked(createEmailProvider).mockImplementation(
      async () =>
        ({
          searchMessages: vi.fn().mockResolvedValue({ messages: [] }),
        }) as never,
    );

    const response = await GET(
      new NextRequest("http://localhost/api/search?text=harbor&sources=mail"),
      routeContext,
    );
    await readNdjson(response);

    expect(createEmailProvider).toHaveBeenCalled();
    expect(redis.eval).not.toHaveBeenCalled();
  });

  it("returns the exact same items as the search_everything MCP tool", async () => {
    const sharedWork = makeMessage({
      id: "work-copy",
      threadId: "thread-work",
      date: "2026-03-10T10:00:00.000Z",
      internalDate: String(Date.parse("2026-03-10T10:00:00.000Z")),
      headers: {
        from: "Alice <alice@example.com>",
        to: "work@acme.example, home@outlook.example",
        subject: "Harbor lease",
        date: "2026-03-10T10:00:00.000Z",
        "message-id": "<dup-lease@example.com>",
      },
    });
    const sharedHome = makeMessage({
      id: "home-copy",
      threadId: "thread-home",
      date: "2026-03-10T10:00:00.000Z",
      internalDate: String(Date.parse("2026-03-10T10:00:00.000Z")),
      headers: {
        from: "Alice <alice@example.com>",
        to: "work@acme.example, home@outlook.example",
        subject: "Harbor lease",
        date: "2026-03-10T10:00:00.000Z",
        "message-id": "<dup-lease@example.com>",
      },
    });
    vi.mocked(createEmailProvider).mockImplementation(
      async ({ emailAccountId }) =>
        ({
          searchMessages: vi.fn().mockResolvedValue({
            messages: [
              emailAccountId === workAccount.id ? sharedWork : sharedHome,
            ],
          }),
        }) as never,
    );
    vi.mocked(searchChatMessages).mockResolvedValue([
      {
        id: "chat-1",
        connectionId: "conn_slack",
        providerMessageId: "ts-1",
        senderId: "U1",
        senderName: "Alice",
        sentAt: new Date("2026-03-12T08:00:00.000Z"),
        text: "Harbor lease signed",
        permalink: "https://acme.slack.com/archives/C1/p1",
        threadId: null,
        isRead: true,
        conversationId: "conv-1",
        conversationName: "#leases",
        provider: "SLACK",
      },
    ]);
    vi.mocked(searchStorageFiles).mockResolvedValue({
      files: [
        {
          id: "file-1",
          emailAccountId: workAccount.id,
          name: "Harbor-Lease.pdf",
          source: "google",
          sourceLabel: "Google Drive",
          spaceId: null,
          spaceName: null,
          mimeType: "application/pdf",
          folder: "/Contracts",
          sizeBytes: 1000,
          modifiedAt: new Date("2026-03-11T09:00:00.000Z"),
          link: "https://drive.google.com/file/d/file-1/view",
          openUrl: "https://drive.google.com/file/d/file-1/view",
          fileId: "file-1",
          owner: null,
          sourceSenderName: null,
          sourceMessageId: null,
        },
      ],
      nextCursor: undefined,
      sources: [],
    });

    const toolResult = await searchEverythingForMcp({
      userId: "user_1",
      text: "harbor lease",
      person: "Alice",
      from: "2026-03-01T00:00:00.000Z",
      to: "2026-03-15T00:00:00.000Z",
      logger,
    });

    const response = await GET(
      new NextRequest(
        "http://localhost/api/search?text=harbor+lease&person=Alice&from=2026-03-01T00:00:00.000Z&to=2026-03-15T00:00:00.000Z",
      ),
      routeContext,
    );
    const lines = await readNdjson(response);
    const done = lines.find((line) => line.type === "done");

    expect(done?.type).toBe("done");
    if (done?.type === "done") {
      expect(done.items).toEqual(toolResult.items);
      expect(done.sources).toEqual(toolResult.sources);
      expect(done.totals).toEqual(toolResult.totals);
    }
  });

  it("never reads another user's account id or userId from query params", async () => {
    prisma.chatReadConnection.findMany.mockResolvedValue([]);
    const response = await GET(
      new NextRequest(
        "http://localhost/api/search?text=harbor&userId=other_user&emailAccountId=other_user_acc",
      ),
      routeContext,
    );
    const lines = await readNdjson(response);

    // The query's userId is ignored; chats and files start at once but stay
    // scoped to the signed-in user, so another user's account reads nothing.
    expect(listMcpEmailAccounts).toHaveBeenCalledWith("user_1");
    expect(resolveMcpEmailAccount).not.toHaveBeenCalled();
    expect(createEmailProvider).not.toHaveBeenCalled();
    expect(searchChatMessages).not.toHaveBeenCalled();
    expect(prisma.chatReadConnection.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          emailAccountId: { in: ["other_user_acc"] },
          emailAccount: { userId: "user_1" },
        },
      }),
    );
    expect(searchStorageFiles).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: "user_1",
        emailAccountId: "other_user_acc",
      }),
    );
    const done = lines.at(-1);
    expect(done?.type).toBe("done");
    if (done?.type === "done") {
      expect(done.items).toEqual([]);
      expect(done.totals.totalItems).toBe(0);
    }
  });

  it("asks no source when no search criteria are provided", async () => {
    const response = await GET(
      new NextRequest("http://localhost/api/search"),
      routeContext,
    );
    const lines = await readNdjson(response);

    expect(response.status).toBe(200);
    expect(listMcpEmailAccounts).not.toHaveBeenCalled();
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({
      type: "done",
      items: [],
      sources: [],
      totals: { totalItems: 0, sourcesTotal: 0 },
    });
  });

  it("keeps the same id, account, and order between stream lines and done line when mailbox B answers before A", async () => {
    const sameDate = "2026-03-10T10:00:00.000Z";
    let resolveWork!: (value: { messages: ParsedMessage[] }) => void;
    const workStarted = new Promise<void>((resolve) => {
      vi.mocked(createEmailProvider).mockImplementation(
        async ({ emailAccountId }) => {
          if (emailAccountId === workAccount.id) {
            return {
              searchMessages: vi.fn().mockImplementation(
                () =>
                  new Promise<{ messages: ParsedMessage[] }>(
                    (resolveSearch) => {
                      resolveWork = resolveSearch;
                      resolve();
                    },
                  ),
              ),
            } as never;
          }
          return {
            searchMessages: vi.fn().mockResolvedValue({
              messages: [
                makeMessage({
                  id: "home-msg",
                  threadId: "home-thread",
                  date: sameDate,
                  internalDate: String(Date.parse(sameDate)),
                  headers: {
                    from: "Alice <alice@example.com>",
                    to: "work@acme.example, home@outlook.example",
                    subject: "Harbor lease",
                    date: sameDate,
                    "message-id": "<same-msg@example.com>",
                  },
                }),
              ],
            }),
          } as never;
        },
      );
    });

    const response = await GET(
      new NextRequest("http://localhost/api/search?text=harbor&sources=mail"),
      routeContext,
    );

    const reader = response.body!.getReader();
    const decoder = new TextDecoder();
    const firstChunk = await reader.read();
    await workStarted;

    const firstLines = decoder
      .decode(firstChunk.value, { stream: true })
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as SearchStreamLine);

    expect(firstLines).toHaveLength(1);
    expect(firstLines[0]).toMatchObject({
      type: "source",
      source: { id: "mail:acc_home" },
      items: [{ id: "home-msg", account: "home@outlook.example" }],
    });

    resolveWork({
      messages: [
        makeMessage({
          id: "work-msg",
          threadId: "work-thread",
          date: sameDate,
          internalDate: String(Date.parse(sameDate)),
          headers: {
            from: "Alice <alice@example.com>",
            to: "work@acme.example, home@outlook.example",
            subject: "Harbor lease",
            date: sameDate,
            "message-id": "<same-msg@example.com>",
          },
        }),
      ],
    });

    let rest = "";
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) break;
      rest += decoder.decode(chunk.value, { stream: true });
    }
    rest += decoder.decode();
    const laterLines = rest
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as SearchStreamLine);

    const secondSource = laterLines.find((line) => line.type === "source");
    const done = laterLines.find((line) => line.type === "done");

    expect(secondSource).toMatchObject({
      type: "source",
      source: { id: "mail:acc_work" },
      items: [],
      merged: [
        {
          id: "home-msg",
          accounts: ["home@outlook.example", "work@acme.example"],
        },
      ],
    });
    expect(done).toMatchObject({
      type: "done",
      items: [
        {
          id: "home-msg",
          account: "home@outlook.example",
          accounts: ["home@outlook.example", "work@acme.example"],
        },
      ],
    });
  });

  it("forwards request.signal so aborting the HTTP request cancels in-flight source work", async () => {
    let observedSignal: AbortSignal | undefined;
    const started = new Promise<void>((resolve) => {
      vi.mocked(createEmailProvider).mockResolvedValue({
        searchMessages: vi
          .fn()
          .mockImplementation(({ signal }: { signal?: AbortSignal }) => {
            observedSignal = signal;
            resolve();
            return new Promise(() => {});
          }),
      } as never);
    });

    const controller = new AbortController();
    const request = new NextRequest(
      "http://localhost/api/search?text=harbor&sources=mail",
      { signal: controller.signal },
    );

    const response = await GET(request, routeContext);
    await started;

    expect(observedSignal).toBeInstanceOf(AbortSignal);
    expect(observedSignal?.aborted).toBe(false);

    controller.abort();
    expect(observedSignal?.aborted).toBe(true);

    // Stream closes cleanly after request abort.
    const reader = response.body!.getReader();
    const next = await reader.read();
    expect(next.done).toBe(true);
  });

  it("ends the stream after 8 seconds with a done line when the list of mailboxes never comes", async () => {
    vi.useFakeTimers();
    try {
      vi.mocked(listMcpEmailAccounts).mockImplementation(
        () => new Promise(() => {}),
      );

      const response = await GET(
        new NextRequest(
          "http://localhost/api/search?text=harbor&sources=mail,files",
        ),
        routeContext,
      );
      const readPromise = readNdjson(response);

      await vi.advanceTimersByTimeAsync(8000);
      const lines = await readPromise;

      const done = lines.at(-1);
      expect(done).toEqual({
        type: "done",
        items: [],
        sources: [
          expect.objectContaining({
            id: "mail",
            kind: "mail",
            state: "slow",
            count: 0,
            hasMore: false,
          }),
          expect.objectContaining({
            id: "files",
            kind: "files",
            state: "ok",
            count: 0,
            hasMore: false,
          }),
        ],
        totals: {
          totalItems: 0,
          sourcesTotal: 2,
          sourcesDone: 2,
          sourcesOk: 1,
          hasMore: false,
        },
      });
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("ends the stream with a done error line when the search itself fails", async () => {
    vi.mocked(listMcpEmailAccounts).mockRejectedValue(
      new Error("Database offline"),
    );

    const response = await GET(
      new NextRequest("http://localhost/api/search?text=harbor&sources=mail"),
      routeContext,
    );

    expect(response.status).toBe(200);
    const lines = await readNdjson(response);
    expect(lines.at(-1)).toEqual({
      type: "done",
      error: true,
      items: [],
      sources: [],
      totals: {
        totalItems: 0,
        sourcesTotal: 0,
        sourcesDone: 0,
        sourcesOk: 0,
        hasMore: false,
      },
    });
  });
});

async function readNdjson(response: Response): Promise<SearchStreamLine[]> {
  const text = await response.text();
  return text
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as SearchStreamLine);
}

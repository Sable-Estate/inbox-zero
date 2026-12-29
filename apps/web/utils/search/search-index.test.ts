import { beforeEach, describe, expect, it, vi } from "vitest";
import { createTestLogger } from "@/__tests__/helpers";
import prisma from "@/utils/__mocks__/prisma";
import { EngineHttpError } from "@/utils/engine/client";
import type { EngineItem, SearchResult } from "@/utils/engine/types";
import type { ParsedMessage } from "@/utils/types";

vi.mock("server-only", () => ({}));
vi.mock("@/utils/prisma");
vi.mock("@/utils/engine/config", () => ({
  getEngineConfig: vi.fn(() => ({
    url: "http://engine.test",
    serviceKey: "made-up-service-key",
    claimKey: "made-up-claim-key",
  })),
  requireEngineConfig: vi.fn(),
  EngineOffError: class extends Error {},
}));
vi.mock("@/utils/mcp/mailbox-budget", () => ({
  createMcpEmailProvider: vi.fn((input) => createEmailProvider(input)),
}));
vi.mock("@/utils/engine/search", () => ({ searchEngine: vi.fn() }));
vi.mock("@/utils/email/provider", () => ({ createEmailProvider: vi.fn() }));
vi.mock("@/utils/mcp/account-selection", () => ({
  listMcpEmailAccounts: vi.fn(),
  resolveMcpEmailAccount: vi.fn(),
}));
vi.mock("@/utils/messaging/chat-read/config", () => ({
  isChatReadEnabled: vi.fn(() => false),
}));
vi.mock("@/utils/messaging/chat-read/store", () => ({
  searchChatMessages: vi.fn(),
}));
vi.mock("@/utils/storage-ledger/search", async (importActual) => ({
  ...(await importActual<typeof import("@/utils/storage-ledger/search")>()),
  searchStorageFiles: vi.fn(),
}));

import { getEngineConfig } from "@/utils/engine/config";
import { searchEngine } from "@/utils/engine/search";
import { createEmailProvider } from "@/utils/email/provider";
import {
  listMcpEmailAccounts,
  resolveMcpEmailAccount,
} from "@/utils/mcp/account-selection";
import { searchStorageFiles } from "@/utils/storage-ledger/search";
import { searchEverythingForMcp } from "@/utils/mcp/search-everything-tool";
import { searchEverything } from "./search-everything";
import { ENGINE_SOURCE_LINES, type EngineSearchRow } from "./engine-sources";

const logger = createTestLogger();

const workAccount = {
  id: "acc_work",
  email: "work@acme.example",
  name: "Work",
  provider: "google",
};

function makeMessage(overrides: Partial<ParsedMessage> = {}): ParsedMessage {
  return {
    id: "m1",
    threadId: "t1",
    snippet: "",
    historyId: "",
    inline: [],
    subject: "Harbor lease",
    date: "2026-03-10T10:00:00.000Z",
    internalDate: String(Date.parse("2026-03-10T10:00:00.000Z")),
    labelIds: ["INBOX"],
    headers: {
      from: "Dana <dana@harbor.example>",
      to: "work@acme.example",
      subject: "Harbor lease",
      date: "2026-03-10T10:00:00.000Z",
      "message-id": "<x@harbor.example>",
    },
    textPlain: "",
    textHtml: "",
    ...overrides,
  };
}

function indexResult(overrides: Partial<SearchResult> = {}): SearchResult {
  return {
    groups: [{ source: "gmail", kind: "email", count: 1 }],
    items: [
      {
        item_id: "m1",
        kind: "email",
        version: 1,
        op: "upsert",
        title: "Harbor lease",
        people: [
          { address: "dana@harbor.example", name: "Dana", role: "from" },
        ],
        dates: { sent_at: "2026-03-10T10:00:00.000Z" },
        container: { thread: "t1" },
        links: {
          message_id: "<x@harbor.example>",
          references: ["<x@harbor.example>"],
          provider_thread_id: "t1",
        },
        labels: [],
        connection_id: "c1",
        source: "gmail",
        matched: ["query:harbor", "query:harbor:title"],
      },
    ],
    next_cursor: null,
    indexed_through: {},
    live_sources: [],
    connections: [{ id: "c1", source: "gmail", sourceRowId: "acc_work" }],
    ...overrides,
  };
}

function attachmentRow(
  overrides: Partial<SearchResult["items"][number]> = {},
): SearchResult["items"][number] {
  return {
    item_id: "m1/file/0",
    kind: "file",
    version: 1,
    op: "upsert",
    title: "harbor-lease.pdf",
    people: [],
    dates: { sent_at: "2026-03-10T10:00:00.000Z" },
    container: { thread: "t1" },
    links: { provider_thread_id: "t1" },
    labels: [],
    connection_id: "c1",
    source: "gmail",
    matched: ["query:harbor", "query:harbor:title"],
    ...overrides,
  };
}

function liveMail(messages: ParsedMessage[]) {
  vi.mocked(createEmailProvider).mockResolvedValue({
    searchMessages: vi.fn().mockResolvedValue({ messages }),
  } as never);
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(getEngineConfig).mockReturnValue({
    url: "http://engine.test",
    serviceKey: "made-up-service-key",
    claimKey: "made-up-claim-key",
  });
  vi.mocked(listMcpEmailAccounts).mockResolvedValue([workAccount]);
  vi.mocked(resolveMcpEmailAccount).mockResolvedValue(workAccount);
  prisma.emailAccount.findMany.mockResolvedValue([
    { id: "acc_work", email: "work@acme.example" },
  ] as never);
  vi.mocked(searchStorageFiles).mockResolvedValue({
    files: [],
    nextCursor: undefined,
    sources: [],
  });
  vi.mocked(searchEngine).mockResolvedValue(indexResult());
  liveMail([]);
});

describe("searchEverything with the index on", () => {
  it("engine off gives today's answer, field for field", async () => {
    vi.mocked(getEngineConfig).mockReturnValue(null);
    liveMail([makeMessage()]);

    const result = await searchEverything({
      userId: "user_1",
      text: "harbor",
      sources: ["mail"],
      logger,
    });

    expect(searchEngine).not.toHaveBeenCalled();
    expect(result.sources.map((s) => s.id)).toEqual(["mail:acc_work"]);
    expect(result.items).toHaveLength(1);
    expect(result.items[0].why).toBeUndefined();
    expect(result.items[0].conversation).toBeUndefined();
  });

  it("one mail from index and live stands once (index first)", async () => {
    liveMail([makeMessage()]);
    vi.mocked(searchEngine).mockResolvedValue(indexResult());

    const result = await searchEverything({
      userId: "user_1",
      text: "harbor",
      sources: ["mail"],
      logger,
    });

    expect(result.items).toHaveLength(1);
    expect(result.items[0].id).toBe("m1");
    expect(result.items[0].conversation).toBe("<x@harbor.example>");
  });

  it("one mail from index and live stands once (live first)", async () => {
    liveMail([makeMessage()]);
    let resolveEngine!: (value: SearchResult) => void;
    vi.mocked(searchEngine).mockImplementation(
      () =>
        new Promise<SearchResult>((resolve) => {
          resolveEngine = resolve;
        }),
    );

    const pending = searchEverything({
      userId: "user_1",
      text: "harbor",
      sources: ["mail"],
      logger,
    });
    await vi.waitFor(() => expect(createEmailProvider).toHaveBeenCalled());
    resolveEngine(indexResult());
    const result = await pending;

    expect(result.items).toHaveLength(1);
    expect(result.items[0].id).toBe("m1");
  });

  it("one mail from index and live stands once through the AI tool (index first)", async () => {
    liveMail([makeMessage()]);
    vi.mocked(searchEngine).mockResolvedValue(indexResult());

    const result = await searchEverythingForMcp({
      userId: "user_1",
      text: "harbor",
      sources: ["mail"],
      logger,
    });

    expect(result.items).toHaveLength(1);
    expect(result.items[0].id).toBe("m1");
  });

  it("one mail from index and live stands once through the AI tool (live first)", async () => {
    liveMail([makeMessage()]);
    let resolveEngine!: (value: SearchResult) => void;
    vi.mocked(searchEngine).mockImplementation(
      () =>
        new Promise<SearchResult>((resolve) => {
          resolveEngine = resolve;
        }),
    );

    const pending = searchEverythingForMcp({
      userId: "user_1",
      text: "harbor",
      sources: ["mail"],
      logger,
    });
    await vi.waitFor(() => expect(createEmailProvider).toHaveBeenCalled());
    resolveEngine(indexResult());
    const result = await pending;

    expect(result.items).toHaveLength(1);
    expect(result.items[0].id).toBe("m1");
  });

  it("two messages with one Message-ID in one mailbox stay two", async () => {
    liveMail([makeMessage({ id: "m1" }), makeMessage({ id: "m2" })]);
    vi.mocked(searchEngine).mockResolvedValue(
      indexResult({ items: [], groups: [] }),
    );

    const result = await searchEverything({
      userId: "user_1",
      text: "harbor",
      sources: ["mail"],
      logger,
    });

    expect(result.items.map((i) => i.id).sort()).toEqual(["m1", "m2"]);
  });

  it("a source without a line is never asked for", async () => {
    liveMail([]);
    await searchEverything({
      userId: "user_1",
      text: "harbor",
      sources: ["mail", "files"],
      logger,
    });

    for (const call of vi.mocked(searchEngine).mock.calls) {
      const inTable = ENGINE_SOURCE_LINES.map((line) => line.source);
      expect(call[1].filters?.source?.every((s) => inTable.includes(s))).toBe(
        true,
      );
      expect(call[1].filters?.source).not.toContain("calendar");
    }
  });

  it("a name in the title only isn't that person", async () => {
    liveMail([]);
    vi.mocked(searchEngine).mockResolvedValue(
      indexResult({
        items: [
          {
            ...indexResult().items[0],
            // matched in the title only, not as a person
            matched: ["query:dana", "query:dana:title"],
            people: [{ address: "someone@else.example", name: "Else" }],
          },
        ],
      }),
    );

    const result = await searchEverything({
      userId: "user_1",
      text: "harbor",
      person: "Dana",
      sources: ["mail"],
      logger,
    });

    expect(result.items).toHaveLength(0);
  });

  it("more than 500 matches: newest first, about N", async () => {
    liveMail([]);
    const items = Array.from({ length: 200 }, (_, i) => ({
      ...indexResult().items[0],
      item_id: `m${i}`,
      links: { message_id: `<x${i}@harbor.example>` },
      dates: { sent_at: new Date(1_700_000_000_000 - i * 1000).toISOString() },
      matched: ["query:harbor", "query:harbor:title"],
    }));
    vi.mocked(searchEngine).mockResolvedValue(
      indexResult({
        items,
        groups: [{ source: "gmail", kind: "email", count: 4132 }],
        next_cursor: "cursor-2",
      }),
    );

    const result = await searchEverything({
      userId: "user_1",
      text: "harbor",
      sources: ["mail"],
      logger,
    });

    const index = result.sources.find((s) => s.id === "index");
    expect(index?.indexGroups?.[0]).toMatchObject({
      kind: "email",
      shown: 200,
      total: 4132,
      more: true,
    });
    expect(result.items[0].id).toBe("m0");
  });

  it("groups null shows 200+", async () => {
    liveMail([]);
    const items = Array.from({ length: 200 }, (_, i) => ({
      ...indexResult().items[0],
      item_id: `m${i}`,
      links: { message_id: `<x${i}@harbor.example>` },
    }));
    vi.mocked(searchEngine).mockResolvedValue(
      indexResult({ items, groups: null, next_cursor: "cursor-2" }),
    );

    const result = await searchEverything({
      userId: "user_1",
      text: "harbor",
      sources: ["mail"],
      logger,
    });

    const index = result.sources.find((s) => s.id === "index");
    expect(index?.indexGroups?.[0]).toMatchObject({
      shown: 200,
      total: null,
      more: true,
    });
  });

  it("an engine that never answers: live results arrive on time, no notice, done", async () => {
    liveMail([makeMessage()]);
    vi.mocked(searchEngine).mockImplementation(
      () => new Promise<SearchResult>(() => {}),
    );

    const result = await searchEverything({
      userId: "user_1",
      text: "harbor",
      sources: ["mail"],
      logger,
    });

    expect(result.items.map((i) => i.id)).toEqual(["m1"]);
    const index = result.sources.find((s) => s.id === "index");
    expect(index?.state).toBe("switched_off");
  });

  it.each([
    ["503", new EngineHttpError(503, "storage_unavailable")],
    ["401", new EngineHttpError(401, "invalid_credentials")],
    ["no network", new EngineHttpError(0, "unreachable")],
  ])("an engine answering %s leaves live results and logs only the code", async (_label, error) => {
    liveMail([makeMessage()]);
    vi.mocked(searchEngine).mockRejectedValue(error);
    const warn = vi.spyOn(logger, "warn");

    const result = await searchEverything({
      userId: "user_1",
      text: "harbor",
      sources: ["mail"],
      logger,
    });

    expect(result.items.map((i) => i.id)).toEqual(["m1"]);
    const indexCall = warn.mock.calls.find(
      (c) => c[0] === "Search index failed",
    );
    expect(indexCall?.[1]).toEqual({ code: (error as EngineHttpError).code });
    expect(JSON.stringify(indexCall?.[1])).not.toContain("harbor");
  });

  it("a removed mailbox's rows are gone at once", async () => {
    liveMail([]);
    vi.mocked(searchEngine).mockResolvedValue(
      indexResult({ connections: [], items: [] }),
    );

    const result = await searchEverything({
      userId: "user_1",
      text: "harbor",
      sources: ["mail"],
      logger,
    });

    expect(result.items).toHaveLength(0);
  });

  it("a chosen mailbox reads further pages", async () => {
    liveMail([]);
    const base = indexResult().items[0];
    const connections = [
      { id: "c1", source: "gmail" as const, sourceRowId: "acc_work" },
    ];
    vi.mocked(searchEngine)
      .mockResolvedValueOnce(
        indexResult({
          items: [
            {
              ...base,
              item_id: "keep1",
              connection_id: "c1",
              links: { message_id: "<keep1@harbor.example>" },
            },
            ...Array.from({ length: 3 }, (_, i) => ({
              ...base,
              item_id: `drop${i}`,
              connection_id: "cX",
              links: { message_id: `<drop${i}@harbor.example>` },
            })),
          ],
          groups: [{ source: "gmail", kind: "email", count: 2 }],
          next_cursor: "page-2",
          connections,
        }),
      )
      .mockResolvedValueOnce(
        indexResult({
          items: [
            {
              ...base,
              item_id: "keep2",
              connection_id: "c1",
              links: { message_id: "<keep2@harbor.example>" },
            },
          ],
          groups: [{ source: "gmail", kind: "email", count: 2 }],
          next_cursor: null,
          connections,
        }),
      );

    const result = await searchEverything({
      userId: "user_1",
      text: "harbor",
      sources: ["mail"],
      emailAccountIds: ["acc_work"],
      logger,
    });

    expect(searchEngine).toHaveBeenCalledTimes(2);
    expect(vi.mocked(searchEngine).mock.calls[1][1].cursor).toBe("page-2");
    expect(result.items.map((i) => i.id).sort()).toEqual(["keep1", "keep2"]);
  });

  it("a drive file opens through the person's ledger row; no row, left out", async () => {
    liveMail([]);
    const base = indexResult().items[0];
    const fileRow = (id: string) => ({
      ...base,
      item_id: id,
      kind: "file" as const,
      title: "Harbor budget",
      connection_id: "c2",
      source: "google_drive" as const,
      links: undefined,
      matched: ["query:harbor", "query:harbor:title"],
    });
    vi.mocked(searchEngine).mockImplementation(async (_u, request) =>
      request.filters?.kinds?.[0] === "file"
        ? indexResult({
            items: [fileRow("f1"), fileRow("f2")],
            groups: [{ source: "google_drive", kind: "file", count: 2 }],
            connections: [
              { id: "c2", source: "google_drive", sourceRowId: "drive_1" },
            ],
          })
        : indexResult({ items: [], groups: [] }),
    );
    prisma.storageFile.findMany.mockResolvedValue([
      {
        id: "sf1",
        emailAccountId: "acc_work",
        name: "Harbor budget",
        source: "google_drive",
        connectionKey: "drive_1",
        fileId: "f1",
        mimeType: null,
        folderPath: null,
        sizeBytes: null,
        providerModifiedAt: new Date("2026-03-10T10:00:00.000Z"),
        webUrl: "https://drive.example/f1",
        sourceMessageId: null,
        ownerEmail: null,
      },
    ] as never);

    const result = await searchEverything({
      userId: "user_1",
      text: "harbor",
      sources: ["files"],
      logger,
    });

    const files = result.items.filter((i) => i.kind === "file");
    expect(files).toHaveLength(1);
    expect(files[0].open).toMatchObject({
      kind: "file",
      url: "https://drive.example/f1",
    });
    expect(files[0].why).toEqual({ kind: "fileName" });
    expect(prisma.storageFile.findMany.mock.calls[0][0]?.where).toMatchObject({
      emailAccount: { userId: "user_1" },
    });
  });

  it("a mail in two mailboxes stands once, live and index in either order", async () => {
    const homeAccount = {
      id: "acc_home",
      email: "home@acme.example",
      name: "Home",
      provider: "google",
    };
    vi.mocked(listMcpEmailAccounts).mockResolvedValue([
      workAccount,
      homeAccount,
    ]);
    vi.mocked(resolveMcpEmailAccount).mockImplementation(
      async ({ emailAccountId }: { emailAccountId?: string }) =>
        (emailAccountId === "acc_home" ? homeAccount : workAccount) as never,
    );
    prisma.emailAccount.findMany.mockResolvedValue([
      { id: "acc_work", email: "work@acme.example" },
      { id: "acc_home", email: "home@acme.example" },
    ] as never);
    vi.mocked(createEmailProvider).mockImplementation((async ({
      emailAccountId,
    }: {
      emailAccountId: string;
    }) => ({
      searchMessages: vi.fn().mockResolvedValue({
        messages: [
          makeMessage({ id: emailAccountId === "acc_home" ? "b1" : "a1" }),
        ],
      }),
    })) as never);
    const base = indexResult().items[0];
    vi.mocked(searchEngine).mockResolvedValue(
      indexResult({
        items: [
          { ...base, item_id: "b1", connection_id: "c2" },
          { ...base, item_id: "a1", connection_id: "c1" },
        ],
        groups: [{ source: "gmail", kind: "email", count: 2 }],
        connections: [
          { id: "c1", source: "gmail", sourceRowId: "acc_work" },
          { id: "c2", source: "gmail", sourceRowId: "acc_home" },
        ],
      }),
    );

    const result = await searchEverything({
      userId: "user_1",
      text: "harbor",
      sources: ["mail"],
      logger,
    });

    expect(result.items.filter((i) => i.kind === "email")).toHaveLength(1);
  });

  it("an exact count when every page was read and a chosen mailbox hides the rest", async () => {
    liveMail([]);
    const base = indexResult().items[0];
    vi.mocked(searchEngine).mockResolvedValue(
      indexResult({
        items: [{ ...base, item_id: "x1", connection_id: "c2" }],
        groups: [{ source: "gmail", kind: "email", count: 1 }],
        connections: [{ id: "c2", source: "gmail", sourceRowId: "acc_home" }],
      }),
    );

    const result = await searchEverything({
      userId: "user_1",
      text: "harbor",
      sources: ["mail"],
      emailAccountIds: ["acc_work"],
      logger,
    });

    const group = result.sources
      .find((source) => source.id === "index")
      ?.indexGroups?.find((g) => g.kind === "email");
    expect(group?.more).toBe(false);
  });

  it("whole conversation: one mail in two mailboxes once, and every page", async () => {
    prisma.emailAccount.findMany.mockResolvedValue([
      { id: "acc_work", email: "work@acme.example" },
      { id: "acc_home", email: "home@acme.example" },
    ] as never);
    const base = indexResult().items[0];
    const connections = [
      { id: "c1", source: "gmail" as const, sourceRowId: "acc_work" },
      { id: "c2", source: "gmail" as const, sourceRowId: "acc_home" },
    ];
    vi.mocked(searchEngine)
      .mockResolvedValueOnce(
        indexResult({
          items: [{ ...base, item_id: "a1", connection_id: "c1" }],
          next_cursor: "more",
          connections,
        }),
      )
      .mockResolvedValueOnce(
        indexResult({
          items: [
            { ...base, item_id: "b1", connection_id: "c2" },
            {
              ...base,
              item_id: "a2",
              connection_id: "c1",
              links: { message_id: "<second@harbor.example>" },
            },
          ],
          next_cursor: null,
          connections,
        }),
      );

    const result = await searchEverything({
      userId: "user_1",
      thread: "<x@harbor.example>",
      logger,
    });

    expect(result.items).toHaveLength(2);
    expect(vi.mocked(searchEngine).mock.calls[1][1].cursor).toBe("more");
    expect(result.items.some((i) => i.accounts.length === 2)).toBe(true);
  });

  it("the reason names the address asked for, the phrase title, and nothing for dates only", async () => {
    liveMail([]);
    const base = indexResult().items[0];
    const askedWith = async (
      input: { text?: string; person?: string; from?: string },
      matched: string[],
    ) => {
      vi.mocked(searchEngine).mockResolvedValue(
        indexResult({
          items: [
            {
              ...base,
              people: [
                { address: "bob@harbor.example", name: "Bob", role: "from" },
                { address: "dana@harbor.example", name: "Dana", role: "to" },
              ],
              matched,
            },
          ],
        }),
      );
      const result = await searchEverything({
        userId: "user_1",
        sources: ["mail"],
        logger,
        ...input,
      });
      return result.items[0]?.why;
    };

    expect(
      await askedWith({ person: "dana@harbor.example" }, ["filter:people"]),
    ).toEqual({ kind: "person", name: "Dana" });
    expect(
      await askedWith({ text: '"harbor lease"' }, ["filter:subject"]),
    ).toEqual({ kind: "title" });
    expect(await askedWith({ from: "2026-03-01" }, [])).toBeUndefined();
  });

  it("two words of a name must be one person, not two", async () => {
    liveMail([]);
    const base = indexResult().items[0];
    vi.mocked(searchEngine).mockResolvedValue(
      indexResult({
        items: [
          {
            ...base,
            people: [
              { address: "dana@jones.example", name: "Dana Jones" },
              { address: "bob@smith.example", name: "Bob Smith" },
            ],
            matched: [
              "query:harbor",
              "query:dana",
              "query:smith",
              "query:dana:person",
              "query:smith:person",
            ],
          },
        ],
      }),
    );

    const result = await searchEverything({
      userId: "user_1",
      text: "harbor",
      person: "Dana Smith",
      sources: ["mail"],
      logger,
    });

    expect(result.items).toHaveLength(0);
  });

  it("a conversation asked while the engine is off runs the ordinary search", async () => {
    vi.mocked(getEngineConfig).mockReturnValue(null);
    liveMail([makeMessage()]);

    const result = await searchEverything({
      userId: "user_1",
      text: "harbor",
      thread: "<x@harbor.example>",
      sources: ["mail"],
      logger,
    });

    expect(searchEngine).not.toHaveBeenCalled();
    expect(result.items).toHaveLength(1);
  });

  it("the AI tool's conversation honours its limit", async () => {
    const base = indexResult().items[0];
    vi.mocked(searchEngine).mockResolvedValue(
      indexResult({
        items: Array.from({ length: 6 }, (_, i) => ({
          ...base,
          item_id: `c${i}`,
          links: { message_id: `<c${i}@harbor.example>` },
        })),
      }),
    );

    const result = await searchEverything({
      userId: "user_1",
      thread: "<x@harbor.example>",
      limit: 3,
      createProvider: vi.fn() as never,
      logger,
    });

    expect(result.items).toHaveLength(3);
    expect(result.totals.hasMore).toBe(true);
  });

  it("a quoted person is asked of the index without the quotes", async () => {
    liveMail([]);
    await searchEverything({
      userId: "user_1",
      text: "harbor",
      person: '"dana@harbor.example"',
      sources: ["mail"],
      logger,
    });

    expect(vi.mocked(searchEngine).mock.calls[0][1].filters?.people).toEqual([
      "dana@harbor.example",
    ]);
  });

  it("a conversation alone with the engine off says so instead of finding nothing", async () => {
    vi.mocked(getEngineConfig).mockReturnValue(null);

    await expect(
      searchEverything({
        userId: "user_1",
        thread: "<x@harbor.example>",
        logger,
      }),
    ).rejects.toThrow();
  });

  it("no total is claimed while a chosen mailbox may hide pages", async () => {
    liveMail([]);
    vi.mocked(searchEngine).mockResolvedValue(
      indexResult({
        groups: [{ source: "gmail", kind: "email", count: 4132 }],
        next_cursor: "more",
      }),
    );

    const result = await searchEverything({
      userId: "user_1",
      text: "harbor",
      sources: ["mail"],
      emailAccountIds: ["acc_work"],
      logger,
    });

    const group = result.sources
      .find((source) => source.id === "index")
      ?.indexGroups?.find((g) => g.kind === "email");
    expect(group).toMatchObject({ more: true, total: null });
  });

  it("many files don't push mail out", async () => {
    liveMail([]);
    const base = indexResult().items[0];
    vi.mocked(searchEngine).mockImplementation(async (_userId, request) => {
      if (request.filters?.kinds?.[0] === "file") {
        return indexResult({
          items: Array.from({ length: 500 }, (_, i) => ({
            ...base,
            item_id: `m${i}/file/0`,
            kind: "file" as const,
            connection_id: "c1",
            title: `file ${i}`,
          })),
          groups: [{ source: "gmail", kind: "file", count: 500 }],
          next_cursor: null,
        });
      }
      return indexResult({
        items: Array.from({ length: 200 }, (_, i) => ({
          ...base,
          item_id: `m${i}`,
          connection_id: "c1",
          links: { message_id: `<m${i}@harbor.example>` },
        })),
        groups: [{ source: "gmail", kind: "email", count: 200 }],
        next_cursor: null,
      });
    });

    const result = await searchEverything({
      userId: "user_1",
      text: "harbor",
      sources: ["mail", "files"],
      logger,
    });

    const index = result.sources.find((s) => s.id === "index");
    expect(index?.indexGroups?.find((g) => g.kind === "email")?.shown).toBe(
      200,
    );
    expect(index?.indexGroups?.find((g) => g.kind === "file")?.shown).toBe(200);
    expect(result.items.filter((i) => i.kind === "email")).toHaveLength(200);
    expect(searchEngine).toHaveBeenCalledTimes(2);
    for (const call of vi.mocked(searchEngine).mock.calls) {
      expect(call[1].limit).toBe(500);
    }
  });

  it("a made-up source needs only its line", async () => {
    liveMail([]);
    ENGINE_SOURCE_LINES.push({
      source: "attachment",
      kinds: ["email"],
      group: "email",
      toEntries: (rows: EngineSearchRow[]) =>
        rows.map((row) => ({
          dedupeKey: `email:${row.source_row_id}:${row.item_id}`,
          item: {
            kind: "email",
            id: row.item_id,
            account: "work@acme.example",
            accounts: ["work@acme.example"],
            title: row.title ?? "",
            people: [],
            date: null,
            snippet: "",
            threadId: null,
            open: {
              kind: "email",
              emailAccountId: row.source_row_id,
              messageId: row.item_id,
              threadId: "",
              locations: [],
            },
          },
          timestampMs: 0,
        })),
    });
    try {
      vi.mocked(searchEngine).mockResolvedValue(
        indexResult({
          items: [
            {
              ...indexResult().items[0],
              source: "attachment",
              item_id: "ms1",
            },
          ],
          connections: [
            { id: "c1", source: "attachment", sourceRowId: "acc_work" },
          ],
        }),
      );

      const result = await searchEverything({
        userId: "user_1",
        text: "harbor",
        sources: ["mail"],
        logger,
      });

      expect(
        vi.mocked(searchEngine).mock.calls[0][1].filters?.source,
      ).toContain("attachment");
      expect(result.items.map((i) => i.id)).toContain("ms1");
    } finally {
      ENGINE_SOURCE_LINES.pop();
    }
  });

  it("each reason of outcome 6", async () => {
    liveMail([]);
    const base = indexResult().items[0];
    const whyOf = async (
      item: Partial<EngineItem> & { matched?: string[] },
      person?: string,
    ) => {
      vi.mocked(searchEngine).mockResolvedValue(
        indexResult({ items: [{ ...base, ...item }] }),
      );
      const result = await searchEverything({
        userId: "user_1",
        text: "harbor",
        person,
        sources: ["mail"],
        logger,
      });
      return result.items[0]?.why;
    };

    expect(
      await whyOf({ matched: ["query:harbor", "query:harbor:title"] }),
    ).toEqual({ kind: "title" });
    expect(
      await whyOf({
        matched: ["query:harbor", "query:harbor:label"],
        labels: ["Harbor"],
      }),
    ).toEqual({ kind: "label", name: "Harbor" });
    expect(
      await whyOf(
        {
          matched: ["query:dana", "query:dana:person"],
          people: [
            { address: "dana@harbor.example", name: "Dana", role: "from" },
          ],
        },
        "Dana",
      ),
    ).toEqual({ kind: "person", name: "Dana" });
    expect(await whyOf({ matched: [] })).toEqual({ kind: "inside" });
    expect(
      await whyOf({
        kind: "file",
        item_id: "m1/file/0",
        matched: ["query:harbor", "query:harbor:title"],
      }),
    ).toEqual({ kind: "fileName" });
  });

  it("an attachment opens its mail by the provider thread when it has no container thread", async () => {
    liveMail([]);
    vi.mocked(searchEngine).mockResolvedValue(
      indexResult({
        groups: [{ source: "gmail", kind: "file", count: 1 }],
        items: [attachmentRow({ container: undefined })],
      }),
    );

    const result = await searchEverything({
      userId: "user_1",
      text: "harbor",
      sources: ["mail"],
      logger,
    });

    const file = result.items.find((i) => i.kind === "file");
    expect(file?.open).toMatchObject({
      kind: "email",
      messageId: "m1",
      threadId: "t1",
    });
  });

  it("an attachment with no thread anywhere is left out", async () => {
    liveMail([]);
    vi.mocked(searchEngine).mockResolvedValue(
      indexResult({
        groups: [{ source: "gmail", kind: "file", count: 1 }],
        items: [attachmentRow({ container: undefined, links: {} })],
      }),
    );

    const result = await searchEverything({
      userId: "user_1",
      text: "harbor",
      sources: ["mail"],
      logger,
    });

    expect(result.items.filter((i) => i.kind === "file")).toHaveLength(0);
  });

  it("accents fold in the why line", async () => {
    liveMail([makeMessage({ subject: "Harbör lease" })]);
    vi.mocked(searchEngine).mockResolvedValue(
      indexResult({ items: [], groups: [] }),
    );

    const result = await searchEverything({
      userId: "user_1",
      text: "harbor",
      sources: ["mail"],
      logger,
    });

    expect(result.items[0]?.why).toEqual({ kind: "title" });
  });

  it("logs carry no searched word, title or address", async () => {
    const quiet = createTestLogger();
    const spies = (["trace", "info", "warn", "error"] as const).map((method) =>
      vi.spyOn(quiet, method),
    );
    liveMail([makeMessage()]);
    vi.mocked(searchEngine).mockResolvedValue(indexResult());

    await searchEverything({
      userId: "user_1",
      text: "harbor",
      person: "Dana",
      sources: ["mail"],
      logger: quiet,
    });

    const logged = spies
      .flatMap((spy) => spy.mock.calls)
      .map((call) => JSON.stringify(call))
      .join("\n");
    expect(logged).not.toContain("harbor");
    expect(logged).not.toContain("Harbor lease");
    expect(logged).not.toContain("dana@harbor.example");
    for (const spy of spies) spy.mockRestore();
  });
});

describe("Outlook mail in the index", () => {
  function outlookResult(items: SearchResult["items"]) {
    return indexResult({
      groups: [
        { source: "microsoft_mail", kind: "email", count: items.length },
      ],
      items: items.map((item) => ({
        ...item,
        source: "microsoft_mail" as const,
      })),
      connections: [
        { id: "c1", source: "microsoft_mail", sourceRowId: "acc_work" },
      ],
    });
  }

  it("Outlook mail is asked for", async () => {
    await searchEverything({
      userId: "user_1",
      text: "harbor",
      sources: ["mail"],
      logger,
    });
    expect(vi.mocked(searchEngine).mock.calls[0][1].filters?.source).toContain(
      "microsoft_mail",
    );
  });

  it("an Outlook email opens in its own mailbox", async () => {
    vi.mocked(searchEngine).mockResolvedValue(
      outlookResult([
        {
          ...indexResult().items[0],
          item_id: "AAMk-outlook-1",
          links: { provider_thread_id: "conv-1" },
          container: { thread: "conv-1" },
        },
      ]),
    );
    const result = await searchEverything({
      userId: "user_1",
      text: "harbor",
      sources: ["mail"],
      logger,
    });
    expect(result.items).toHaveLength(1);
    expect(result.items[0].open).toMatchObject({
      kind: "email",
      emailAccountId: "acc_work",
      messageId: "AAMk-outlook-1",
      threadId: "conv-1",
    });
    expect(result.items[0].account).toBe("work@acme.example");
  });

  it("an Outlook attachment opens its mail", async () => {
    vi.mocked(searchEngine).mockResolvedValue(
      outlookResult([
        attachmentRow({
          item_id: "AAMk-outlook-1/file/1",
          container: { thread: "conv-1" },
        }),
      ]),
    );
    const result = await searchEverything({
      userId: "user_1",
      text: "harbor",
      sources: ["mail"],
      logger,
    });
    const file = result.items.find((i) => i.kind === "file");
    expect(file?.open).toMatchObject({
      kind: "email",
      emailAccountId: "acc_work",
      messageId: "AAMk-outlook-1",
      threadId: "conv-1",
    });
  });

  it("one Outlook email found live and in the index stands once", async () => {
    liveMail([
      makeMessage({
        id: "AAMk-outlook-1",
        threadId: "conv-1",
        headers: { ...makeMessage().headers, "message-id": "" },
      }),
    ]);
    vi.mocked(searchEngine).mockResolvedValue(
      outlookResult([
        {
          ...indexResult().items[0],
          item_id: "AAMk-outlook-1",
          links: { provider_thread_id: "conv-1" },
          container: { thread: "conv-1" },
        },
      ]),
    );
    const result = await searchEverything({
      userId: "user_1",
      text: "harbor",
      sources: ["mail"],
      logger,
    });
    expect(result.items).toHaveLength(1);
  });
});

describe("calendar events in the one search", () => {
  const calendarConnection = {
    id: "cal_work",
    email: "work@acme.example",
    emailAccountId: "acc_work",
  };

  function eventRow(
    overrides: Partial<SearchResult["items"][number]> = {},
  ): SearchResult["items"][number] {
    return {
      item_id: "ev1",
      kind: "event",
      version: 1,
      op: "upsert",
      title: "Harbor lease review",
      people: [
        { address: "dana@harbor.example", name: "Dana", role: "organizer" },
      ],
      dates: {
        start_at: "2026-03-10T10:00:00.000Z",
        end_at: "2026-03-10T11:00:00.000Z",
      },
      labels: ["Harbor room"],
      url: "https://calendar.google.com/calendar/event?eid=made-up",
      connection_id: "c1",
      source: "calendar",
      matched: ["query:harbor", "query:harbor:title"],
      ...overrides,
    };
  }

  function eventResult(overrides: Partial<SearchResult> = {}): SearchResult {
    return indexResult({
      groups: [{ source: "calendar", kind: "event", count: 1 }],
      items: [eventRow()],
      connections: [{ id: "c1", source: "calendar", sourceRowId: "cal_work" }],
      ...overrides,
    });
  }

  beforeEach(() => {
    prisma.calendarConnection.findMany.mockResolvedValue([
      calendarConnection,
    ] as never);
  });

  it("the default search asks the index for events beside mail", async () => {
    liveMail([]);
    vi.mocked(searchEngine).mockResolvedValue(eventResult());

    await searchEverything({ userId: "user_1", text: "harbor", logger });

    const asked = vi
      .mocked(searchEngine)
      .mock.calls.map((call) => call[1].filters?.kinds);
    expect(asked).toContainEqual(["email"]);
    expect(asked).toContainEqual(["event"]);
  });

  it("an event is found with its row, its link and one count", async () => {
    liveMail([]);
    vi.mocked(searchEngine).mockResolvedValue(eventResult());

    const result = await searchEverything({
      userId: "user_1",
      text: "harbor",
      sources: ["events"],
      logger,
    });

    expect(vi.mocked(searchEngine).mock.calls[0][1].filters?.kinds).toEqual([
      "event",
    ]);
    expect(result.items).toHaveLength(1);
    const item = result.items[0];
    expect(item.kind).toBe("event");
    expect(item.title).toBe("Harbor lease review");
    expect(item.account).toBe("work@acme.example");
    expect(item.people).toEqual(["Dana"]);
    expect(item.event).toEqual({
      start: "2026-03-10T10:00:00.000Z",
      end: "2026-03-10T11:00:00.000Z",
      allDay: false,
      place: "Harbor room",
    });
    expect(item.open).toEqual({
      kind: "event",
      emailAccountId: "acc_work",
      url: "https://calendar.google.com/calendar/event?eid=made-up",
    });
    expect(item.why).toEqual({ kind: "title" });
    const index = result.sources.find((source) => source.id === "index");
    expect(index?.indexGroups).toEqual([
      { kind: "event", shown: 1, total: 1, more: false },
    ]);
    expect(index?.count).toBe(1);
  });

  it("the same meeting in two accounts stands once, naming both", async () => {
    liveMail([]);
    prisma.calendarConnection.findMany.mockResolvedValue([
      calendarConnection,
      {
        id: "cal_home",
        email: "home@acme.example",
        emailAccountId: "acc_home",
      },
    ] as never);
    vi.mocked(searchEngine).mockResolvedValue(
      eventResult({
        groups: [{ source: "calendar", kind: "event", count: 2 }],
        items: [eventRow(), eventRow({ connection_id: "c2" })],
        connections: [
          { id: "c1", source: "calendar", sourceRowId: "cal_work" },
          { id: "c2", source: "calendar", sourceRowId: "cal_home" },
        ],
      }),
    );

    const result = await searchEverything({
      userId: "user_1",
      text: "harbor",
      sources: ["events"],
      logger,
    });

    expect(result.items).toHaveLength(1);
    expect(result.items[0].accounts).toEqual([
      "work@acme.example",
      "home@acme.example",
    ]);
    // One meeting, so the count is one and exact, not a floor.
    const index = result.sources.find((source) => source.id === "index");
    expect(index?.indexGroups).toEqual([
      { kind: "event", shown: 1, total: 1, more: false },
    ]);
    expect(index?.count).toBe(2);
  });

  it("an all-day event is whole UTC days", async () => {
    liveMail([]);
    vi.mocked(searchEngine).mockResolvedValue(
      eventResult({
        items: [
          eventRow({
            dates: {
              start_at: "2026-03-10T00:00:00.000Z",
              end_at: "2026-03-11T00:00:00.000Z",
            },
          }),
        ],
      }),
    );

    const result = await searchEverything({
      userId: "user_1",
      text: "harbor",
      logger,
    });

    expect(result.items[0].event?.allDay).toBe(true);
  });

  it("index off: no event request and the answer is today's, field for field", async () => {
    vi.mocked(getEngineConfig).mockReturnValue(null);
    liveMail([makeMessage()]);

    const before = await searchEverything({
      userId: "user_1",
      text: "harbor",
      sources: ["mail", "chats", "files"],
      logger,
    });
    const after = await searchEverything({
      userId: "user_1",
      text: "harbor",
      logger,
    });

    expect(searchEngine).not.toHaveBeenCalled();
    expect(after).toEqual(before);
    expect(after.items.some((item) => item.kind === "event")).toBe(false);
  });

  it("events asked alone with the index off ask nothing and find nothing", async () => {
    vi.mocked(getEngineConfig).mockReturnValue(null);
    liveMail([makeMessage()]);

    const result = await searchEverything({
      userId: "user_1",
      text: "harbor",
      sources: ["events"],
      logger,
    });

    expect(searchEngine).not.toHaveBeenCalled();
    expect(result.items).toEqual([]);
    expect(result.sources).toEqual([]);
  });

  it("another person's event never appears", async () => {
    liveMail([]);
    vi.mocked(searchEngine).mockResolvedValue(
      eventResult({
        connections: [
          { id: "c1", source: "calendar", sourceRowId: "cal_someone_else" },
        ],
      }),
    );

    const result = await searchEverything({
      userId: "user_1",
      text: "harbor",
      logger,
    });

    expect(result.items).toEqual([]);
    const where = prisma.calendarConnection.findMany.mock.calls[0][0]?.where;
    expect(where).toMatchObject({ emailAccount: { userId: "user_1" } });
  });

  it("a removed calendar gives nothing", async () => {
    liveMail([]);
    prisma.calendarConnection.findMany.mockResolvedValue([] as never);
    vi.mocked(searchEngine).mockResolvedValue(eventResult());

    const result = await searchEverything({
      userId: "user_1",
      text: "harbor",
      logger,
    });

    expect(result.items).toEqual([]);
  });

  it("a chosen mailbox keeps only its own events", async () => {
    liveMail([]);
    prisma.calendarConnection.findMany.mockResolvedValue([
      calendarConnection,
      {
        id: "cal_home",
        email: "home@acme.example",
        emailAccountId: "acc_home",
      },
    ] as never);
    vi.mocked(searchEngine).mockResolvedValue(
      eventResult({
        items: [eventRow(), eventRow({ connection_id: "c2", item_id: "ev2" })],
        connections: [
          { id: "c1", source: "calendar", sourceRowId: "cal_work" },
          { id: "c2", source: "calendar", sourceRowId: "cal_home" },
        ],
      }),
    );

    const result = await searchEverything({
      userId: "user_1",
      text: "harbor",
      emailAccountIds: ["acc_work"],
      logger,
    });

    expect(result.items.map((item) => item.id)).toEqual(["ev1"]);
  });

  it("events are answered by the index, so every source completes", async () => {
    liveMail([]);
    vi.mocked(searchEngine).mockResolvedValue(eventResult());

    const result = await searchEverything({
      userId: "user_1",
      text: "harbor",
      sources: ["events"],
      logger,
    });

    expect(result.totals.sourcesTotal).toBe(1);
    expect(result.totals.sourcesDone).toBe(1);
    expect(result.items).toHaveLength(1);
  });

  it("the AI tool gives events with kind, start and end", async () => {
    liveMail([]);
    vi.mocked(searchEngine).mockResolvedValue(eventResult());

    const result = await searchEverythingForMcp({
      userId: "user_1",
      text: "harbor",
      logger,
    });

    expect(result.items).toHaveLength(1);
    expect(result.items[0].kind).toBe("event");
    expect(result.items[0].event?.start).toBe("2026-03-10T10:00:00.000Z");
    expect(result.items[0].event?.end).toBe("2026-03-10T11:00:00.000Z");
  });
});

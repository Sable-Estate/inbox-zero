import { beforeEach, describe, expect, it, vi } from "vitest";
import { createTestLogger } from "@/__tests__/helpers";
import prisma from "@/utils/__mocks__/prisma";
import { EngineHttpError } from "@/utils/engine/client";
import type { SearchResult } from "@/utils/engine/types";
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
vi.mock("@/utils/storage-ledger/search", () => ({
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
import { searchEverything } from "./search-everything";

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
      expect(call[1].filters?.source).toEqual(["gmail"]);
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
});

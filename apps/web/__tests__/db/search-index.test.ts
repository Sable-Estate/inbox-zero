import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { createTestLogger } from "@/__tests__/helpers";

const settings = vi.hoisted(() => ({
  ENGINE_URL: "http://engine.invalid" as string | undefined,
  ENGINE_SERVICE_KEY: "made-up-service-key" as string | undefined,
  ENGINE_CLAIM_KEY: "made-up-claim-key-of-32-characters!!" as
    | string
    | undefined,
}));
vi.mock("@/env", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/env")>();
  const env = new Proxy(original.env, {
    get: (target, key) =>
      key in settings
        ? settings[key as keyof typeof settings]
        : Reflect.get(target, key),
  });
  return { ...original, env };
});
vi.mock("@/utils/email/provider", () => ({
  createEmailProvider: vi.fn(),
}));
vi.mock("@/utils/messaging/chat-read/config", () => ({
  isChatReadEnabled: vi.fn(() => false),
}));
vi.mock("@/utils/storage-ledger/search", () => ({
  searchStorageFiles: vi.fn(),
}));

import prisma from "@/utils/prisma";
import { FakeEngine } from "@/__tests__/helpers/engine-fake";
import { createEmailProvider } from "@/utils/email/provider";
import { searchStorageFiles } from "@/utils/storage-ledger/search";
import { enqueueEngineItems } from "@/utils/engine/outbox";
import {
  ensureEngineConnection,
  retireConnection,
} from "@/utils/engine/identity";
import { runEngineSync } from "@/utils/engine/run";
import { searchEngine } from "@/utils/engine/search";
import type { EngineItem } from "@/utils/engine/types";
import { searchEverything } from "@/utils/search/search-everything";
import { searchEverythingForMcp } from "@/utils/mcp/search-everything-tool";
import type { ParsedMessage } from "@/utils/types";

const logger = createTestLogger();
const suffix = Math.random().toString(36).slice(2, 8);
const userA = `search-index-a-${suffix}`;
const userB = `search-index-b-${suffix}`;
let engine: FakeEngine;
const clock = new Date("2026-12-25T10:00:00Z");

vi.setConfig({ testTimeout: 60_000 });

function mail(id: string, overrides: Partial<EngineItem> = {}): EngineItem {
  return {
    item_id: id,
    kind: "email",
    version: 1,
    op: "upsert",
    title: "Harbor lease",
    people: [{ address: "dana@harbor.example", name: "Dana", role: "from" }],
    dates: { sent_at: "2026-03-10T10:00:00.000Z" },
    container: { thread: `thread-${id}` },
    links: {
      message_id: `<${id}@harbor.example>`,
      references: [`<${id}@harbor.example>`],
      provider_thread_id: `thread-${id}`,
    },
    labels: ["Harbor"],
    ...overrides,
  };
}

async function seedUser(id: string) {
  await prisma.user.create({ data: { id, email: `${id}@example.invalid` } });
  const account = await prisma.account.create({
    data: { userId: id, provider: "google", providerAccountId: `${id}-google` },
  });
  await prisma.emailAccount.create({
    data: {
      id,
      email: `${id}@example.invalid`,
      userId: id,
      accountId: account.id,
    },
  });
  await ensureEngineConnection({
    source: "gmail",
    sourceRowId: id,
    now: clock,
  });
}

async function ingest(sourceRowId: string, items: EngineItem[]) {
  await enqueueEngineItems({ source: "gmail", sourceRowId, items, now: clock });
  await runEngineSync(clock);
}

async function cleanup() {
  await prisma.engineOutbox.deleteMany();
  await prisma.engineConnection.deleteMany();
  await prisma.enginePerson.deleteMany();
  await prisma.user.deleteMany({ where: { id: { in: [userA, userB] } } });
}

describe.skipIf(!process.env.RUN_DB_TESTS)("Search index isolation", () => {
  beforeEach(async () => {
    await cleanup();
    settings.ENGINE_URL = "http://engine.invalid";
    settings.ENGINE_SERVICE_KEY = "made-up-service-key";
    settings.ENGINE_CLAIM_KEY = "made-up-claim-key-of-32-characters!!";
    engine = new FakeEngine();
    vi.stubGlobal("fetch", (url: string, init: RequestInit) =>
      engine.fetch(url, init),
    );
    vi.mocked(createEmailProvider).mockResolvedValue({
      searchMessages: vi.fn().mockResolvedValue({ messages: [] }),
    } as never);
    vi.mocked(searchStorageFiles).mockResolvedValue({
      files: [],
      nextCursor: undefined,
      sources: [],
    });
    await seedUser(userA);
    await seedUser(userB);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });
  afterAll(cleanup);

  it("two people: neither finds the other's mail or file, by word, person, thread or mailbox id", async () => {
    await ingest(userA, [
      mail("a1"),
      {
        ...mail("a1"),
        item_id: "a1/file/1",
        kind: "file",
        title: "Harbor lease.pdf",
      },
    ]);
    await ingest(userB, [
      mail("b1", {
        people: [{ address: "dana@harbor.example", name: "Dana" }],
      }),
      {
        ...mail("b1"),
        item_id: "b1/file/1",
        kind: "file",
        title: "Harbor lease.pdf",
      },
    ]);

    const byWord = await searchEngine(userA, { query: "harbor" });
    expect(byWord.items.map((i) => i.item_id).sort()).toEqual([
      "a1",
      "a1/file/1",
    ]);

    const byPerson = await searchEngine(userA, {
      filters: { people: ["dana@harbor.example"] },
    });
    expect(byPerson.items.every((i) => i.connection_id !== undefined)).toBe(
      true,
    );
    expect(byPerson.items.map((i) => i.item_id)).not.toContain("b1");

    const byThread = await searchEngine(userA, {
      filters: { thread: "<b1@harbor.example>" },
    });
    expect(byThread.items).toHaveLength(0);

    const everything = await searchEverything({
      userId: userA,
      text: "harbor",
      emailAccountIds: [userB],
      logger,
    });
    expect(everything.items).toHaveLength(0);
  });

  it("one mail from index and live stands once", async () => {
    await ingest(userA, [mail("a1")]);
    const liveMessage: ParsedMessage = {
      id: "a1",
      threadId: "thread-a1",
      snippet: "",
      historyId: "",
      inline: [],
      subject: "Harbor lease",
      date: "2026-03-10T10:00:00.000Z",
      internalDate: String(Date.parse("2026-03-10T10:00:00.000Z")),
      labelIds: ["INBOX"],
      headers: {
        from: "Dana <dana@harbor.example>",
        to: `${userA}@example.invalid`,
        subject: "Harbor lease",
        date: "2026-03-10T10:00:00.000Z",
        "message-id": "<a1@harbor.example>",
      },
      textPlain: "",
      textHtml: "",
    };
    vi.mocked(createEmailProvider).mockResolvedValue({
      searchMessages: vi.fn().mockResolvedValue({ messages: [liveMessage] }),
    } as never);

    const result = await searchEverything({
      userId: userA,
      text: "harbor",
      sources: ["mail"],
      logger,
    });

    expect(result.items).toHaveLength(1);
    expect(result.items[0].id).toBe("a1");
    expect(result.items[0].conversation).toBe("<a1@harbor.example>");
  });

  it("a removed mailbox's rows are gone at once", async () => {
    await ingest(userA, [mail("a1")]);
    const connection = await prisma.engineConnection.findFirstOrThrow({
      where: { sourceRowId: userA },
    });
    await retireConnection(connection.id, clock);
    await runEngineSync(clock);

    const result = await searchEngine(userA, { query: "harbor" });
    expect(result.items).toHaveLength(0);
  });

  it("opening another person's message id is refused", async () => {
    await ingest(userA, [mail("a1")]);
    await ingest(userB, [mail("b1")]);

    const result = await searchEngine(userA, {
      filters: { thread: "<b1@harbor.example>" },
    });
    expect(result.items).toHaveLength(0);
  });

  it("route and AI tool give the same items", async () => {
    await ingest(userA, [mail("a1")]);

    const screen = await searchEverything({
      userId: userA,
      text: "harbor",
      sources: ["mail"],
      logger,
    });
    const tool = await searchEverythingForMcp({
      userId: userA,
      text: "harbor",
      sources: ["mail"],
      logger,
    });

    expect(tool.items.map((i) => i.id)).toEqual(screen.items.map((i) => i.id));
  });
});

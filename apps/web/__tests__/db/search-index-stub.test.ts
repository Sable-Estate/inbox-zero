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

// Runs only against a running stand-in: ENGINE_STUB_URL, ENGINE_STUB_SERVICE_KEY
// and ENGINE_STUB_CLAIM_KEY (made-up keys the stand-in was started with).
const settings = vi.hoisted(() => ({
  ENGINE_URL: process.env.ENGINE_STUB_URL,
  ENGINE_SERVICE_KEY: process.env.ENGINE_STUB_SERVICE_KEY,
  ENGINE_CLAIM_KEY: process.env.ENGINE_STUB_CLAIM_KEY,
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
import { createEmailProvider } from "@/utils/email/provider";
import { searchStorageFiles } from "@/utils/storage-ledger/search";
import { enqueueEngineItems } from "@/utils/engine/outbox";
import { ensureEngineConnection } from "@/utils/engine/identity";
import { runEngineSync } from "@/utils/engine/run";
import { searchEngine } from "@/utils/engine/search";
import type { EngineItem } from "@/utils/engine/types";
import { searchEverything } from "@/utils/search/search-everything";

const logger = createTestLogger();
const suffix = Math.random().toString(36).slice(2, 8);
const user = `search-stub-${suffix}`;
const boxOne = `${user}-one`;
const boxTwo = `${user}-two`;
const clock = new Date("2026-12-25T10:00:00Z");

vi.setConfig({ testTimeout: 180_000 });

function mail(id: string, overrides: Partial<EngineItem> = {}): EngineItem {
  return {
    item_id: id,
    kind: "email",
    version: 1,
    op: "upsert",
    title: `stubword ${id}`,
    people: [{ address: "dana@harbor.example", name: "Dana", role: "from" }],
    dates: {
      sent_at: new Date(
        Date.parse("2026-03-10T10:00:00Z") - Number(id.slice(1)) * 1000,
      ).toISOString(),
    },
    container: { thread: `thread-${id}` },
    links: {
      message_id: `<${id}@harbor.example>`,
      references: ["<root@harbor.example>"],
      provider_thread_id: `thread-${id}`,
    },
    ...overrides,
  };
}

async function seedBox(id: string) {
  const account = await prisma.account.create({
    data: {
      userId: user,
      provider: "google",
      providerAccountId: `${id}-google`,
    },
  });
  await prisma.emailAccount.create({
    data: {
      id,
      email: `${id}@example.invalid`,
      userId: user,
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
  await prisma.emailAccount.deleteMany({ where: { userId: user } });
  await prisma.account.deleteMany({ where: { userId: user } });
  await prisma.user.deleteMany({ where: { id: user } });
}

describe.skipIf(!process.env.RUN_DB_TESTS || !process.env.ENGINE_STUB_URL)(
  "Search index against the engine stand-in",
  () => {
    beforeEach(async () => {
      await cleanup();
      await prisma.user.create({
        data: { id: user, email: `${user}@example.invalid` },
      });
      await seedBox(boxOne);
      await seedBox(boxTwo);
      vi.mocked(createEmailProvider).mockResolvedValue({
        searchMessages: vi.fn().mockResolvedValue({ messages: [] }),
      } as never);
      vi.mocked(searchStorageFiles).mockResolvedValue({
        files: [],
        nextCursor: undefined,
        sources: [],
      });
    });
    afterEach(() => vi.restoreAllMocks());
    afterAll(cleanup);

    it("5,000 made-up mails: newest match first, index answer under 1 second", async () => {
      const items = Array.from({ length: 5000 }, (_, i) =>
        mail(`m${String(i).padStart(4, "0")}`),
      );
      await ingest(boxOne, items);

      const started = Date.now();
      const result = await searchEngine(user, {
        query: "stubword",
        limit: 500,
      });
      const elapsed = Date.now() - started;

      expect(elapsed).toBeLessThan(1000);
      expect(result.items.length).toBeGreaterThan(0);
      const times = result.items.map((i) =>
        Date.parse(i.dates?.sent_at ?? "1970-01-01"),
      );
      const sorted = [...times].sort((a, b) => b - a);
      expect(times).toEqual(sorted);
      expect(result.groups?.[0]?.count).toBe(5000);
    });

    it("a conversation over two mailboxes", async () => {
      await ingest(boxOne, [mail("c1")]);
      await ingest(boxTwo, [mail("c2")]);

      const result = await searchEngine(user, {
        filters: { thread: "<root@harbor.example>" },
      });
      const boxes = new Set(result.items.map((i) => i.connection_id));
      expect(result.items.map((i) => i.item_id).sort()).toEqual(["c1", "c2"]);
      expect(boxes.size).toBe(2);

      const screen = await searchEverything({
        userId: user,
        thread: "<root@harbor.example>",
        logger,
      });
      expect(screen.items.map((i) => i.id).sort()).toEqual(["c1", "c2"]);
    });

    it("a person by name with two addresses", async () => {
      await ingest(boxOne, [
        mail("p1", {
          people: [{ address: "dana@one.example", name: "Dana", role: "from" }],
        }),
        mail("p2", {
          people: [{ address: "dana@two.example", name: "Dana", role: "from" }],
        }),
      ]);

      const result = await searchEverything({
        userId: user,
        text: "stubword",
        person: "Dana",
        sources: ["mail"],
        logger,
      });
      const ids = result.items.map((i) => i.id).sort();
      expect(ids).toEqual(["p1", "p2"]);
      expect(result.items.every((i) => i.why?.kind === "person")).toBe(true);
    });
  },
);

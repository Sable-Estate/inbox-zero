import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";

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

const world = vi.hoisted(() => ({
  boxes: new Map<string, { gmail: unknown }>(),
  broken: new Set<string>(),
  budgetCalls: [] as {
    priority: string;
    cost: number;
    emailAccountId: string;
  }[],
  pauseMs: 0,
  slowMs: 0,
}));
vi.mock("@/utils/email/local-mail-sync-budget", async (importOriginal) => {
  const actual =
    await importOriginal<
      typeof import("@/utils/email/local-mail-sync-budget")
    >();
  return {
    ...actual,
    withLocalMailSyncBudget: async (
      input: { priority: string; cost: number; emailAccountId: string },
      operation: (signal: AbortSignal) => Promise<unknown>,
    ) => {
      world.budgetCalls.push(input);
      if (world.pauseMs)
        throw new actual.LocalMailSyncPausedError(world.pauseMs);
      if (world.slowMs)
        await new Promise((resolve) => setTimeout(resolve, world.slowMs));
      return await operation(new AbortController().signal);
    },
  };
});
vi.mock("@/utils/email-account-client", () => ({
  getGmailClientForEmail: async ({
    emailAccountId,
  }: {
    emailAccountId: string;
  }) => {
    const box = world.boxes.get(emailAccountId);
    if (!box || world.broken.has(emailAccountId))
      throw new Error(`token failure for ${emailAccountId}@example.invalid`);
    return box.gmail;
  },
}));

import prisma from "@/utils/prisma";
import { FakeMailbox } from "@/__tests__/helpers/gmail-fake";
import { registerEngineFeed, unregisterEngineFeed } from "@/utils/engine/feed";
import { ensureEngineConnection } from "@/utils/engine/identity";
import { gmailMailFeed } from "@/utils/engine/mail/mail-feed";
import { runEngineMail } from "@/utils/engine/mail/run";
import { createRunClock } from "@/utils/engine/run-clock";
import { runEngineSync } from "@/utils/engine/run";
import { searchEngine } from "@/utils/engine/search";

const MINUTE = 60 * 1000;
const user = `engine-stub-${Math.random().toString(36).slice(2, 8)}`;
let clock = new Date("2026-12-25T10:00:00Z");

class Crash extends Error {}

vi.setConfig({ testTimeout: 120_000 });

describe.skipIf(!process.env.RUN_DB_TESTS || !process.env.ENGINE_STUB_URL)(
  "Engine mail reader against the engine stand-in",
  () => {
    const box = new FakeMailbox();
    beforeEach(() => {
      world.boxes = new Map([[user, box]]);
      registerEngineFeed("gmail", gmailMailFeed);
    });
    afterEach(() => unregisterEngineFeed("gmail"));
    afterAll(async () => {
      await prisma.engineOutbox.deleteMany();
      await prisma.engineConnection.deleteMany();
      await prisma.enginePerson.deleteMany();
      await prisma.user.deleteMany({ where: { id: user } });
    });

    it("250 messages through a stop, a replay, trash, restore and deletion: the stand-in holds exactly the mailbox", async () => {
      await prisma.user.create({
        data: { id: user, email: `${user}@example.invalid` },
      });
      const account = await prisma.account.create({
        data: {
          userId: user,
          provider: "google",
          providerAccountId: `${user}-g`,
        },
      });
      await prisma.emailAccount.create({
        data: {
          id: user,
          email: `${user}@example.invalid`,
          userId: user,
          accountId: account.id,
        },
      });
      await ensureEngineConnection({
        source: "gmail",
        sourceRowId: user,
        now: clock,
      });
      for (let i = 1; i <= 250; i++) {
        const id = `m${String(i).padStart(3, "0")}`;
        box.add({
          id,
          internalDate: Date.parse("2026-12-20T10:00:00Z") - i * MINUTE,
          subject: `stubword ${id}`,
          attachments: i % 10 === 0 ? [{ name: `invoice-${id}.pdf` }] : [],
        });
      }
      box.beforeCall = (name, count) => {
        if (name === "list" && count === 2) throw new Crash();
      };
      await step();
      box.beforeCall = (name, count) => {
        if (name === "get" && count === 3) throw new Crash();
      };
      await step(11 * MINUTE);
      box.beforeCall = null;
      for (let i = 0; i < 6; i++) await step(11 * MINUTE);
      expect(await held()).toEqual(expected());

      box.add({ id: "new-1", internalDate: clock.getTime() });
      box.setLabels("m002", ["TRASH"]);
      const cursor = (await prisma.engineMailReader.findFirstOrThrow())
        .changeCursor;
      await step();
      await prisma.engineMailReader.updateMany({
        data: { changeCursor: cursor },
      });
      await step();
      expect(await held()).toEqual(expected());

      box.setLabels("m010", ["TRASH"]);
      await step();
      expect(await held()).not.toContain("m010/file/1");
      box.setLabels("m010", ["INBOX"]);
      box.setLabels("m020", ["TRASH"]);
      await step();
      box.remove("m020");
      await step();
      expect(await held()).toEqual(expected());
    });

    function expected() {
      return box
        .kept()
        .flatMap((m) => [
          m.id,
          ...m.attachments.map((_, i) => `${m.id}/file/${i + 1}`),
        ])
        .sort();
    }

    async function held() {
      const result = await searchEngine(user, { limit: 5000 });
      return result.items.map((i) => i.item_id).sort();
    }

    async function step(afterMs = 3 * MINUTE) {
      clock = new Date(clock.getTime() + afterMs);
      await runEngineSync(
        clock,
        createRunClock(clock, () => 0),
      );
      await runEngineMail(
        clock,
        createRunClock(clock, () => 0, 200_000),
      );
      await runEngineSync(
        clock,
        createRunClock(clock, () => 0),
      );
    }
  },
);

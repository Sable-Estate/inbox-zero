import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";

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

const world = vi.hoisted(() => ({
  boxes: new Map<string, { client: unknown }>(),
  thrownInside: [] as number[],
  store: new Map<string, unknown>(),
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
      try {
        return await operation(new AbortController().signal);
      } catch (error) {
        world.thrownInside.push(
          (error as { statusCode?: number }).statusCode ?? 0,
        );
        throw error;
      }
    },
  };
});
vi.mock("@/utils/email-account-client", () => ({
  getOutlookClientForEmail: async ({
    emailAccountId,
  }: {
    emailAccountId: string;
  }) => {
    const box = world.boxes.get(emailAccountId);
    if (!box || world.broken.has(emailAccountId))
      throw new Error(`token failure for ${emailAccountId}@example.invalid`);
    return box.client;
  },
}));
vi.mock("@/utils/redis", () => ({
  redis: {
    get: async (key: string) => world.store.get(key) ?? null,
    set: async (key: string, value: unknown) => {
      world.store.set(key, value);
      return "OK";
    },
  },
}));

import prisma from "@/utils/prisma";
import { FakeEngine } from "@/__tests__/helpers/engine-fake";
import { FakeOutlook } from "@/__tests__/helpers/outlook-fake";
import { unregisterEngineFeed } from "@/utils/engine/feed";
import { mailFeed } from "@/utils/engine/mail/mail-feed";
import { runEngineMail } from "@/utils/engine/mail/run";
import "@/utils/engine/mail/register";
import { registerEngineFeed } from "@/utils/engine/feed";
import { createRunClock } from "@/utils/engine/run-clock";
import { runEngineSync } from "@/utils/engine/run";
import { searchEngine } from "@/utils/engine/search";

const MINUTE = 60 * 1000;
const users = ["engine-a", "engine-b"];
let engine: FakeEngine;
let logged: string[];
let clock: Date;
let a: FakeOutlook;
let b: FakeOutlook;

class Crash extends Error {
  constructor() {
    super("crash");
    this.name = "Crash";
  }
}

vi.setConfig({ testTimeout: 120_000 });

describe.skipIf(!process.env.RUN_DB_TESTS)(
  "Engine mail reader, Outlook",
  () => {
    beforeEach(async () => {
      await cleanup();
      settings.ENGINE_URL = "http://engine.invalid";
      settings.ENGINE_SERVICE_KEY = "made-up-service-key";
      settings.ENGINE_CLAIM_KEY = "made-up-claim-key-of-32-characters!!";
      engine = new FakeEngine();
      vi.stubGlobal("fetch", (url: string, init: RequestInit) =>
        engine.fetch(url, init),
      );
      logged = [];
      for (const level of ["log", "error", "warn", "info"] as const) {
        vi.spyOn(console, level).mockImplementation((...args) => {
          logged.push(args.join(" "));
        });
      }
      clock = new Date("2026-12-25T10:00:00Z");
      registerEngineFeed("microsoft_mail", mailFeed);
      a = new FakeOutlook();
      b = new FakeOutlook();
      a.now = b.now = clock.getTime();
      world.boxes = new Map([
        ["engine-a", a],
        ["engine-b", b],
      ]);
      world.broken.clear();
      world.budgetCalls = [];
      world.thrownInside = [];
      world.store.clear();
      world.pauseMs = 0;
      world.slowMs = 0;
      for (const id of users) await seedUser(id);
    });
    afterEach(() => {
      vi.unstubAllGlobals();
      vi.restoreAllMocks();
      unregisterEngineFeed("microsoft_mail");
    });
    afterAll(cleanup);

    it("one mailbox of 250 survives a stop, a replay, a move, a trash, a restore and a permanent deletion: the engine holds exactly the mailbox", async () => {
      await prisma.user.delete({ where: { id: "engine-b" } });
      fill(a, 250);

      // Stop after the first list page was saved.
      a.beforeCall = ({ url, count }) => {
        if (url === "/me/messages" && count > 8) throw new Crash();
      };
      await step();
      const afterStop = await prisma.engineMailReader.findFirstOrThrow();
      expect(afterStop.catchupCursor).not.toBeNull();
      expect(afterStop.tries).toBe(1);
      expect(await prisma.engineMailItem.count()).toBeGreaterThanOrEqual(50);

      // Stop after a page was asked, before its commit; the process died holding the lease.
      const asked = a.count("/me/messages");
      a.beforeCall = ({ url }) => {
        if (url === "/me/messages") throw new Crash();
      };
      await prisma.engineMailReader.updateMany({
        data: { leaseUntil: new Date(clock.getTime() + 10 * MINUTE) },
      });
      await step(MINUTE);
      expect(a.count("/me/messages")).toBe(asked); // still held: nobody else asks
      await step(11 * MINUTE);
      a.beforeCall = null;
      for (let i = 0; i < 12; i++) await step(11 * MINUTE);
      expect(await engineIds()).toEqual(expectedIds(a));
      expect(await prisma.engineMailItem.count()).toBe(250);

      // A change page replayed: nothing is sent twice.
      a.now = clock.getTime();
      a.add({ id: "new-1", received: clock.getTime() });
      a.move("m002", "deleteditems");
      const cursorBefore = (await prisma.engineMailReader.findFirstOrThrow())
        .changeCursor;
      await step();
      const sent = await outboxItemsSent();
      await prisma.engineMailReader.updateMany({
        data: { changeCursor: cursorBefore },
      });
      await step();
      expect(await outboxItemsSent()).toBe(sent);
      expect(await engineIds()).toEqual(expectedIds(a));
      expect(await engineIds()).not.toContain("m002");
      expect(await engineIds()).toContain("new-1");

      // Moved to another folder: still there, in the folder's name.
      a.addFolder("F-clients", "clients", "F-root");
      a.now = clock.getTime();
      a.change("m005", { parentFolderId: "F-clients" });
      await step();
      const moved = engine
        .visibleItems((await link()).id)
        .find((i) => i.item_id === "m005");
      expect(moved?.labels).toContain("clients");

      // Trashed, restored, permanently deleted.
      a.now = clock.getTime();
      a.move("m010", "deleteditems");
      await step();
      expect(await engineIds()).not.toContain("m010");
      expect(await engineIds()).not.toContain("m010/file/1");
      a.now = clock.getTime();
      a.move("m010", "inbox");
      await step();
      expect(await engineIds()).toContain("m010");
      expect(await engineIds()).toContain("m010/file/1");
      a.remove("m020");
      // Found by the check, six hours later, not by the changes.
      for (let i = 0; i < 4; i++) await step(2 * HOUR());
      expect(await engineIds()).toEqual(expectedIds(a));
      expect(await engineIds()).not.toContain("m020");
    });

    it("two people: the same message id in both mailboxes, each finds only their own, a failing mailbox holds up no one", async () => {
      a.add({ id: "same-1", subject: "alphaword plan" });
      b.add({ id: "same-1", subject: "betaword plan" });
      await step();
      await step();
      expect(
        (await searchEngine("engine-a", { query: "plan" })).items.map(
          (i) => i.title,
        ),
      ).toEqual(["alphaword plan"]);
      expect(
        (await searchEngine("engine-b", { query: "plan" })).items.map(
          (i) => i.title,
        ),
      ).toEqual(["betaword plan"]);

      world.broken.add("engine-a");
      b.now = clock.getTime();
      b.add({ id: "same-2", subject: "betaword later" });
      await step();
      expect(
        (await searchEngine("engine-b", { query: "later" })).items,
      ).toHaveLength(1);
      expect((await readerOf("engine-a")).tries).toBe(1);
      expect((await readerOf("engine-b")).tries).toBe(0);
    });

    it("words planted in body, preview and attachment data are never requested, stored, sent or logged; no address or subject in logs", async () => {
      a.add({
        id: "p1",
        subject: "secretsubject",
        attachments: [
          {
            id: "x",
            name: "plan.pdf",
            contentType: "application/pdf",
            size: 10,
            isInline: false,
          },
        ],
      });
      await step();
      await step();
      world.broken.add("engine-a");
      await step(HOUR());
      world.broken.clear();
      const urls = JSON.stringify(a.calls);
      for (const word of ["body", "Preview", "contentBytes", "bcc", "Bcc"])
        expect(urls).not.toContain(word);
      const everything = JSON.stringify(
        [
          await prisma.engineOutbox.findMany(),
          await prisma.engineMailItem.findMany(),
          engine.requests,
          logged,
        ],
        (_key, value) => (typeof value === "bigint" ? String(value) : value),
      );
      for (const word of ["BODYWORD", "PREVIEWWORD", "ATTACHMENTWORD"])
        expect(everything).not.toContain(word);
      const text = logged.join("\n");
      expect(text).not.toContain("secretsubject");
      expect(text).not.toContain("example.invalid");
      expect(await engineIds()).toEqual(["p1", "p1/file/1"]);
    });

    it("every request is in the budget, at cost 1 for Microsoft; engine off asks nothing", async () => {
      fill(a, 60);
      await step();
      await step();
      const mine = world.budgetCalls.filter(
        (c) => c.emailAccountId === "engine-a",
      );
      expect(mine.length).toBe(a.calls.length);
      expect(mine.every((c) => c.cost === 1)).toBe(true);
      expect(world.budgetCalls.some((c) => c.priority === "backfill")).toBe(
        true,
      );
      expect(world.budgetCalls.some((c) => c.priority === "current")).toBe(
        true,
      );
      settings.ENGINE_URL = undefined;
      const calls = a.calls.length;
      expect(await runEngineMail(clock)).toEqual({ engine: "off" });
      expect(a.calls.length).toBe(calls);
    });
  },
);

function HOUR() {
  return 60 * MINUTE;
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
  for (const box of [a, b]) box.now = clock.getTime();
}

function fill(box: FakeOutlook, count: number) {
  for (let i = 1; i <= count; i++) {
    const id = `m${String(i).padStart(3, "0")}`;
    box.add({
      id,
      received: Date.parse("2026-12-20T10:00:00Z") - i * MINUTE,
      modified: Date.parse("2026-12-20T10:00:00Z"),
      cc: i % 7 === 0 ? ["cc@example.invalid"] : [],
      attachments:
        i % 10 === 0
          ? [
              {
                id: "1",
                name: `invoice-${id}.pdf`,
                contentType: "application/pdf",
                size: 5,
                isInline: false,
              },
              {
                id: "2",
                name: "pic.png",
                contentType: "image/png",
                size: 1,
                isInline: true,
              },
            ]
          : [],
    });
  }
}

function expectedIds(box: FakeOutlook) {
  return box
    .kept()
    .flatMap((m) => [
      m.id,
      ...m.attachments
        .filter((x) => !(x.isInline && x.contentType.startsWith("image/")))
        .map((_, i) => `${m.id}/file/${i + 1}`),
    ])
    .sort();
}

async function link() {
  return await prisma.engineConnection.findFirstOrThrow({
    where: { sourceRowId: "engine-a", retiredAt: null },
  });
}

async function engineIds() {
  const connections = await prisma.engineConnection.findMany({
    where: { sourceRowId: "engine-a", retiredAt: null },
  });
  return connections
    .flatMap((c) => engine.visibleItems(c.id))
    .map((i) => i.item_id)
    .sort();
}

async function outboxItemsSent() {
  return engine.ingestRequests().reduce((n, r) => n + r.body.items.length, 0);
}

async function readerOf(user: string) {
  const connection = await prisma.engineConnection.findFirstOrThrow({
    where: { sourceRowId: user, retiredAt: null },
  });
  return await prisma.engineMailReader.findUniqueOrThrow({
    where: { connectionId: connection.id },
  });
}

async function seedUser(id: string) {
  await prisma.user.create({ data: { id, email: `${id}@example.invalid` } });
  const account = await prisma.account.create({
    data: {
      userId: id,
      provider: "microsoft",
      providerAccountId: `${id}-microsoft`,
    },
  });
  await prisma.emailAccount.create({
    data: {
      id,
      email: `${id}@example.invalid`,
      userId: id,
      accountId: account.id,
    },
  });
}

async function cleanup() {
  await prisma.engineOutbox.deleteMany();
  await prisma.engineConnection.deleteMany();
  await prisma.enginePerson.deleteMany();
  await prisma.user.deleteMany({ where: { id: { startsWith: "engine-" } } });
}

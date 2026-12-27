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
  boxes: new Map<string, { gmail: unknown }>(),
  broken: new Set<string>(),
  budgetCalls: [] as {
    priority: string;
    cost: number;
    emailAccountId: string;
  }[],
  pauseMs: 0,
  slowMs: 0,
  thrownInside: [] as number[],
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
        world.thrownInside.push((error as { code?: number }).code ?? 0);
        throw error;
      }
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

vi.mock("@/utils/email/provider", () => ({
  createEmailProvider: async () => ({ getSendAsAddresses: async () => [] }),
}));

import prisma from "@/utils/prisma";
import { FakeEngine } from "@/__tests__/helpers/engine-fake";
import { FakeMailbox } from "@/__tests__/helpers/gmail-fake";
import {
  ensureEngineConnection,
  retireConnection,
} from "@/utils/engine/identity";
import { unregisterEngineFeed } from "@/utils/engine/feed";
import { mailFeed } from "@/utils/engine/mail/mail-feed";
import { findDue, runEngineMail } from "@/utils/engine/mail/run";
import { runMailReader } from "@/utils/engine/mail/reader";
import "@/utils/engine/mail/register";
import { registerEngineFeed } from "@/utils/engine/feed";
import { createRunClock } from "@/utils/engine/run-clock";
import { runEngineSync } from "@/utils/engine/run";
import { searchEngine } from "@/utils/engine/search";
import { forgetAddressBookSupport } from "@/utils/engine/address-books/support";

const MINUTE = 60 * 1000;
const DAY = 24 * 60 * MINUTE;
const users = ["engine-a", "engine-b"];
let engine: FakeEngine;
let logged: string[];
let clock: Date;
let a: FakeMailbox;
let b: FakeMailbox;

class Crash extends Error {
  constructor() {
    super("crash");
    this.name = "Crash";
  }
}

vi.setConfig({ testTimeout: 120_000 });

describe.skipIf(!process.env.RUN_DB_TESTS)("Engine mail reader", () => {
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
    forgetAddressBookSupport();
    registerEngineFeed("gmail", mailFeed);
    a = new FakeMailbox();
    b = new FakeMailbox();
    world.boxes = new Map([
      ["engine-a", a],
      ["engine-b", b],
    ]);
    world.broken.clear();
    world.budgetCalls = [];
    world.pauseMs = 0;
    world.slowMs = 0;
    for (const id of users) await seedUser(id);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    unregisterEngineFeed("gmail");
  });
  afterAll(cleanup);

  it("one mailbox of 250 survives a stop, a replay and a deletion: the engine holds exactly the mailbox", async () => {
    await prisma.user.delete({ where: { id: "engine-b" } });
    await ensureEngineConnection({
      source: "gmail",
      sourceRowId: "engine-a",
      now: clock,
    });
    fill(a, 250);

    // Stop after the first list page was saved.
    a.beforeCall = (name, count) => {
      if (name === "list" && count === 2) throw new Crash();
    };
    await step();
    const afterStop = await prisma.engineMailReader.findFirstOrThrow();
    expect(afterStop.catchupCursor).not.toBeNull();
    expect(afterStop.tries).toBe(1);
    expect(await prisma.engineMailItem.count()).toBeGreaterThanOrEqual(100);

    // Stop after a read, before its commit; the process died holding the lease.
    a.beforeCall = (name, count) => {
      if (name === "get" && count === 3) throw new Crash();
    };
    await prisma.engineMailReader.updateMany({
      data: { leaseUntil: new Date(clock.getTime() + 10 * MINUTE) },
    });
    const gets = a.count("get");
    await step(MINUTE);
    expect(a.count("get")).toBe(gets); // still held: nobody else reads
    await step(11 * MINUTE);
    await step(11 * MINUTE);
    a.beforeCall = null;
    for (let i = 0; i < 6; i++) await step(11 * MINUTE);
    expect(await engineIds()).toEqual(expectedIds(a));
    expect(await prisma.engineMailItem.count()).toBe(250);

    // A change page replayed: nothing is sent twice.
    a.add({ id: "new-1", internalDate: clock.getTime() });
    a.setLabels("m002", ["TRASH"]);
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

    // Trashed, restored, permanently deleted.
    a.setLabels("m010", ["TRASH"]);
    await step();
    expect(await engineIds()).not.toContain("m010");
    expect(await engineIds()).not.toContain("m010/file/1");
    a.setLabels("m010", ["INBOX"]);
    await step();
    expect(await engineIds()).toContain("m010");
    expect(await engineIds()).toContain("m010/file/1");
    a.setLabels("m020", ["TRASH"]);
    await step();
    a.remove("m020");
    await step();
    expect(await engineIds()).toEqual(expectedIds(a));
    expect(await engineIds()).not.toContain("m020");
  });

  it("Bcc of sent mail goes, of received mail never", async () => {
    a.add({
      id: "sent1",
      labelIds: ["SENT"],
      to: "To One <to1@example.invalid>",
      bcc: "Hidden One <bcc1@example.invalid>, bcc2@example.invalid",
    });
    a.add({
      id: "recv1",
      labelIds: ["INBOX"],
      bcc: "stranger@example.invalid",
    });
    await step();
    const stored = engine.visibleItems(await connectionOf("engine-a"));
    const people = (id: string) =>
      (stored.find((i) => i.item_id === id)?.people ?? []) as {
        address: string;
        role: string;
      }[];
    expect(
      people("sent1")
        .filter((p) => p.role === "bcc")
        .map((p) => p.address),
    ).toEqual(["bcc1@example.invalid", "bcc2@example.invalid"]);
    expect(people("recv1").some((p) => p.role === "bcc")).toBe(false);
    expect(JSON.stringify(engine.requests)).not.toContain("stranger@");
    // never on a file of the mail
    expect(
      stored
        .filter((i) => i.kind === "file")
        .some((i) => JSON.stringify(i).includes("bcc")),
    ).toBe(false);
  });

  it("engine without the routes: no Bcc", async () => {
    engine.books.absent = true;
    a.add({
      id: "sent1",
      labelIds: ["SENT"],
      bcc: "bcc1@example.invalid",
    });
    await step();
    expect(JSON.stringify(engine.requests)).not.toContain("bcc1@");
    expect(engine.visibleItems(await connectionOf("engine-a"))).toHaveLength(1);
    expect(a.count("list")).toBeGreaterThan(0);
    expect(
      a.calls.filter((c) => c.name === "list" && c.params.labelIds),
    ).toHaveLength(0);
  });

  it("old sent mail once more, once only", async () => {
    engine.books.absent = true;
    a.add({ id: "old1", labelIds: ["SENT"], bcc: "bcc1@example.invalid" });
    a.add({ id: "old2", labelIds: ["INBOX"] });
    await step();
    const conn = await connectionOf("engine-a");
    expect(JSON.stringify(engine.visibleItems(conn))).not.toContain("bcc1@");
    const reads = (id: string) =>
      a.calls.filter((c) => c.name === "get" && c.params.id === id).length;
    expect([reads("old1"), reads("old2")]).toEqual([1, 1]);

    // the engine now has the routes
    engine.books.absent = false;
    forgetAddressBookSupport();
    await step();
    await step();
    await step();
    expect(JSON.stringify(engine.visibleItems(conn))).toContain("bcc1@");
    // sent mail was read once more for its Bcc, received mail for the bulk mark
    expect([reads("old1"), reads("old2")]).toEqual([2, 2]);
    const done = await prisma.engineMailReader.findFirstOrThrow({
      where: { connectionId: conn },
    });
    expect(done.bccDone).toBe(true);

    // and not again
    await step();
    await step();
    expect([reads("old1"), reads("old2")]).toEqual([2, 2]);

    // taken away and given back: the list goes once more
    engine.books.absent = true;
    forgetAddressBookSupport();
    a.add({ id: "new1", labelIds: ["SENT"], bcc: "bcc9@example.invalid" });
    await step();
    expect(JSON.stringify(engine.visibleItems(conn))).not.toContain("bcc9@");
    engine.books.absent = false;
    forgetAddressBookSupport();
    await step();
    await step();
    await step();
    expect(JSON.stringify(engine.visibleItems(conn))).toContain("bcc9@");
  });

  it("an engine that blips is not an engine without the routes: sent mail is not sent again", async () => {
    a.add({ id: "s1", labelIds: ["SENT"], bcc: "bcc1@example.invalid" });
    await step();
    await step();
    await step();
    const conn = await connectionOf("engine-a");
    // versions, not requests: a refused batch is sent again as it was
    const sends = () =>
      new Set(
        engine
          .ingestRequests()
          .flatMap((r) => r.body.items)
          .filter((i: { item_id: string }) => i.item_id === "s1")
          .map((i: { version: number }) => i.version),
      ).size;
    expect(
      (
        await prisma.engineMailReader.findFirstOrThrow({
          where: { connectionId: conn },
        })
      ).bccDone,
    ).toBe(true);
    const before = sends();
    // the answer to the question is lost, not "no"
    forgetAddressBookSupport();
    engine.down = 503;
    // the message changes while the answer is not known: it keeps its Bcc
    a.setLabels("s1", ["SENT", "Label_1"]);
    await step();
    engine.down = null;
    expect(
      (
        await prisma.engineMailReader.findFirstOrThrow({
          where: { connectionId: conn },
        })
      ).bccDone,
    ).toBe(true);
    forgetAddressBookSupport();
    await step();
    await step();
    const items = engine
      .visibleItems(conn)
      .filter((i) => i.item_id === "s1")
      .flatMap((i) => (i.people ?? []) as { role: string }[]);
    expect(items.some((p) => p.role === "bcc")).toBe(true);
    // the change itself was sent once, with its Bcc
    expect(sends()).toBe(before + 1);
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
    b.add({ id: "same-2", subject: "betaword later" });
    await step();
    expect(
      (await searchEngine("engine-b", { query: "later" })).items,
    ).toHaveLength(1);
    expect((await readerOf("engine-a")).tries).toBe(1);
    expect((await readerOf("engine-b")).tries).toBe(0);
  });

  it("words planted in body, snippet and attachment data are never requested, stored, sent or logged", async () => {
    a.add({ id: "p1", attachments: [{ name: "plan.pdf" }] });
    await step();
    await step();
    const fields = a.calls
      .filter((c) => c.name === "get")
      .map((c) => String(c.params.fields));
    expect(fields.length).toBeGreaterThan(0);
    for (const f of fields) expect(f).not.toMatch(/snippet|raw|data/);
    const everything = JSON.stringify(
      [
        await prisma.engineOutbox.findMany(),
        await prisma.engineMailItem.findMany(),
        engine.requests,
        logged,
      ],
      (_key, value) => (typeof value === "bigint" ? String(value) : value),
    );
    for (const word of ["BODYWORD", "SNIPPETWORD", "ATTACHMENTWORD"])
      expect(everything).not.toContain(word);
    expect(JSON.stringify(engine.requests)).not.toContain("hidden@");
  });

  it("file names are found and go with their mail; inline pictures are not files", async () => {
    a.add({
      id: "f1",
      subject: "contract",
      attachments: [
        { name: "signed-contract.pdf" },
        { name: "logo.png", inline: true },
      ],
    });
    await step();
    await step();
    const found = await searchEngine("engine-a", { query: "signed-contract" });
    expect(found.items.map((i) => [i.item_id, i.kind])).toEqual([
      ["f1/file/1", "file"],
    ]);
    expect(await engineIds()).toEqual(["f1", "f1/file/1"]);
    a.setLabels("f1", ["TRASH"]);
    await step();
    expect(await engineIds()).toEqual([]);
  });

  it("no address or subject in logs", async () => {
    a.add({
      id: "l1",
      subject: "secretsubject",
      from: "x <lone@example.invalid>",
    });
    world.broken.add("engine-a");
    await step();
    await step();
    world.broken.clear();
    await step(HOUR());
    const text = logged.join("\n");
    expect(text).not.toContain("secretsubject");
    expect(text).not.toContain("example.invalid");
  });

  it("a pause is not a failure", async () => {
    a.add({ id: "q1" });
    await step();
    world.pauseMs = 90_000;
    await step();
    const reader = await readerOf("engine-a");
    expect(reader.tries).toBe(0);
    expect(reader.nextReadAt.getTime()).toBe(clock.getTime() + 90_000);
    expect(logged.join("\n")).not.toContain("Mail reader failed");
  });

  it("20 waiting batches stop reading, changes are still noted", async () => {
    a.add({ id: "w1" });
    await step();
    await step();
    const connection = await prisma.engineConnection.findFirstOrThrow({
      where: { sourceRowId: "engine-a" },
    });
    const person = connection.personId;
    await prisma.engineOutbox.createMany({
      data: Array.from({ length: 20 }, () => ({
        personId: person,
        connectionId: connection.id,
        kind: "batch",
        body: { items: [] },
        batchId: crypto.randomUUID(),
        nextTryAt: new Date(clock.getTime() + 10 * DAY),
      })),
    });
    a.add({ id: "w2" });
    const gets = a.count("get");
    await step();
    expect(a.count("get")).toBe(gets);
    expect(
      await prisma.engineMailItem.findUniqueOrThrow({
        where: {
          connectionId_messageId: {
            connectionId: connection.id,
            messageId: "w2",
          },
        },
      }),
    ).toMatchObject({ due: 3 });
  });

  it("a lost change cursor heals, deletions included", async () => {
    fill(a, 30);
    await step();
    await step();
    await step();
    expect(await engineIds()).toEqual(expectedIds(a));
    a.remove("m003");
    a.add({ id: "late-1", internalDate: clock.getTime() });
    a.historyFloor = a.counter + 1;
    await step();
    await step(11 * MINUTE);
    await step(11 * MINUTE);
    expect(await engineIds()).toEqual(expectedIds(a));
    expect(await engineIds()).not.toContain("m003");
    expect(await engineIds()).toContain("late-1");
  });

  it("the daily list makes no Gmail request, and an item missing in the engine is sent again", async () => {
    fill(a, 20);
    await step();
    await step();
    const connection = await prisma.engineConnection.findFirstOrThrow({
      where: { sourceRowId: "engine-a" },
    });
    engine.connections.get(connection.id)!.items.delete("m005");
    const calls = a.calls.length;
    const page = await mailFeed.listItems(feedConnection(connection), null);
    expect(page.items.map((i) => i.itemId)).toContain("m005");
    expect(a.calls.length).toBe(calls);
    await step(DAY + MINUTE); // the daily list finds it missing
    await step();
    await step();
    expect(await engineIds()).toEqual(expectedIds(a));
  });

  it("a parked item is tried after a day, not before", async () => {
    fill(a, 12);
    await step();
    await step();
    const connection = await prisma.engineConnection.findFirstOrThrow({
      where: { sourceRowId: "engine-a" },
    });
    const row = await prisma.engineMailItem.findUniqueOrThrow({
      where: {
        connectionId_messageId: {
          connectionId: connection.id,
          messageId: "m005",
        },
      },
    });
    engine.connections.get(connection.id)!.items.delete("m005");
    await prisma.engineOutbox.create({
      data: {
        personId: connection.personId,
        connectionId: connection.id,
        kind: "batch",
        parkedCode: "invalid_item",
        parkedItems: [["m005", Number(row.version)]],
        createdAt: new Date(clock.getTime() + DAY - 2 * MINUTE),
      },
    });
    await step(DAY);
    await step();
    await step();
    expect(await engineIds()).not.toContain("m005");
    await step(DAY);
    await step();
    await step();
    expect(await engineIds()).toContain("m005");
  });

  it("a relinked account starts empty", async () => {
    fill(a, 15);
    await step();
    await step();
    const first = await prisma.engineConnection.findFirstOrThrow({
      where: { sourceRowId: "engine-a" },
    });
    expect(
      await prisma.engineMailItem.count({ where: { connectionId: first.id } }),
    ).toBe(15);
    await retireConnection(first.id, clock);
    expect(
      await prisma.engineMailItem.count({ where: { connectionId: first.id } }),
    ).toBe(0);
    expect(
      await prisma.engineMailReader.count({
        where: { connectionId: first.id },
      }),
    ).toBe(0);
    await step();
    const second = await prisma.engineConnection.findFirstOrThrow({
      where: { sourceRowId: "engine-a", retiredAt: null },
    });
    expect(second.id).not.toBe(first.id);
    expect(
      await prisma.engineMailItem.count({ where: { connectionId: second.id } }),
    ).toBeLessThanOrEqual(15);
    await step();
    await step();
    expect(engine.visibleItems(second.id)).toHaveLength(16);
  });

  it("engine off: no query, no Gmail request", async () => {
    settings.ENGINE_CLAIM_KEY = undefined;
    const find = vi.spyOn(prisma.engineConnection, "findMany");
    expect(await runEngineMail(clock)).toEqual({ engine: "off" });
    expect(find).not.toHaveBeenCalled();
    expect(a.calls).toHaveLength(0);
    expect(world.budgetCalls).toHaveLength(0);
  });

  it("two runs at once read once", async () => {
    fill(a, 10);
    await step();
    const connection = await prisma.engineConnection.findFirstOrThrow({
      where: { sourceRowId: "engine-a" },
    });
    world.slowMs = 20;
    const c = createRunClock(clock, () => 0);
    await Promise.all([
      runMailReader(connection.id, c),
      runMailReader(connection.id, c),
    ]);
    const ids = a.calls.filter((x) => x.name === "get").map((x) => x.params.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids).toHaveLength(10);
  });

  it("every Gmail request goes through the budget, backfill for catch-up and current for changes", async () => {
    fill(a, 12);
    await step();
    await step();
    a.setLabels("m001", ["INBOX", "STARRED"]);
    world.budgetCalls = [];
    await step();
    expect(world.budgetCalls.length).toBeGreaterThan(0);
    expect(world.budgetCalls.every((c) => c.cost <= 200)).toBe(true);
    expect(world.budgetCalls.some((c) => c.priority === "current")).toBe(true);
  });

  it("one unreadable message among ten holds up nobody; a long 5xx outage gives up on no message; a 429 is thrown inside the budget", async () => {
    for (let i = 1; i <= 10; i++) a.add({ id: `t${i}` });
    a.beforeCall = (name) => {
      if (name === "get" && a.calls.at(-1)?.params.id === "t5")
        throw Object.assign(new Error("bad"), { code: 400 });
    };
    await step();
    await step();
    expect((await engineIds()).sort()).toEqual(
      ["t1", "t2", "t3", "t4", "t6", "t7", "t8", "t9", "t10"].sort(),
    );
    const bad = await prisma.engineMailItem.findFirstOrThrow({
      where: { messageId: "t5" },
    });
    expect(bad.tries).toBeGreaterThan(0);
    expect(bad.nextTryAt).not.toBeNull();
    expect((await readerOf("engine-a")).tries).toBe(0);

    // Every read fails with 503 for a long time: the mailbox, not a message.
    a.beforeCall = (name) => {
      if (name === "get") throw Object.assign(new Error("down"), { code: 503 });
    };
    a.add({ id: "t11" });
    for (let i = 0; i < 12; i++) await step(2 * HOUR());
    expect(
      await prisma.engineMailItem.count({
        where: { messageId: "t11", tries: { gt: 0 } },
      }),
    ).toBe(0);
    expect((await readerOf("engine-a")).tries).toBeGreaterThan(0);

    a.beforeCall = (name) => {
      if (name === "get") throw Object.assign(new Error("slow"), { code: 429 });
    };
    world.thrownInside = [];
    await step(2 * HOUR());
    expect(world.thrownInside).toContain(429);
  });

  const reset = () =>
    Object.assign(new TypeError("fetch failed"), {
      cause: Object.assign(new Error("read ECONNRESET"), {
        code: "ECONNRESET",
      }),
    });

  it("connection reset in the middle: the messages read before it are sent", async () => {
    for (let i = 1; i <= 30; i++) a.add({ id: `n${i}` });
    let reads = 0;
    a.beforeCall = (name) => {
      if (name === "get" && ++reads > 5) throw reset();
    };
    await step();
    await step();
    expect((await engineIds()).length).toBe(5);
    expect(
      await prisma.engineMailItem.count({ where: { tries: { gt: 0 } } }),
    ).toBe(0);
  });

  it("only network errors, five runs long: no message is given up", async () => {
    for (let i = 1; i <= 10; i++) a.add({ id: `n${i}` });
    await step();
    await step();
    await prisma.engineMailItem.updateMany({ data: { due: 1 } });
    a.beforeCall = (name) => {
      if (name === "get") throw reset();
    };
    for (let i = 0; i < 6; i++) await step(3 * HOUR());
    expect(
      await prisma.engineMailItem.count({ where: { tries: { gt: 0 } } }),
    ).toBe(0);
    a.beforeCall = null;
    for (let i = 0; i < 4; i++) await step(3 * HOUR());
    expect(await prisma.engineMailItem.count({ where: { due: 1 } })).toBe(0);
    expect((await engineIds()).length).toBe(10);
  });

  it("one message that always resets among ten is given up after five tries, the nine are sent", async () => {
    a.add({ id: "bad" });
    for (let i = 1; i <= 9; i++) a.add({ id: `u${i}` });
    a.beforeCall = (name) => {
      if (name === "get" && a.calls.at(-1)?.params.id === "bad") throw reset();
    };
    for (let i = 0; i < 45; i++) {
      await prisma.engineMailItem.updateMany({
        where: { messageId: { startsWith: "u" } },
        data: { due: 1 },
      });
      await step(5 * MINUTE);
    }
    const bad = await prisma.engineMailItem.findFirstOrThrow({
      where: { messageId: "bad" },
    });
    expect(bad.tries).toBe(5);
    expect(bad.due).toBe(0);
    expect((await engineIds()).filter((id) => id.startsWith("u"))).toHaveLength(
      9,
    );
  });

  it("a repair request that comes while the message is read is not lost", async () => {
    a.add({ id: "r1" });
    await step();
    await step();
    const connection = await prisma.engineConnection.findFirstOrThrow({
      where: { sourceRowId: "engine-a", retiredAt: null },
    });
    const sentBefore = await outboxItemsSent();
    await prisma.engineMailItem.updateMany({
      where: { messageId: "r1" },
      data: { due: 1 },
    });
    a.beforeCall = async (name) => {
      if (name !== "get") return;
      a.beforeCall = null;
      await mailFeed.readItems(feedConnection(connection), ["r1"]);
    };
    await step();
    // Not saved as unchanged: it is read again and sent again.
    expect(await outboxItemsSent()).toBeGreaterThan(sentBefore);
    const row = await prisma.engineMailItem.findFirstOrThrow({
      where: { messageId: "r1" },
    });
    expect(row.due).toBe(0);
    expect(row.mark).not.toBeNull();
  });

  it("250 due mailboxes: those without a reader first, then the longest waiting, before the limit of 200", async () => {
    const now = new Date("2026-12-25T10:00:00Z");
    await prisma.enginePerson.create({
      data: { id: "p-many", userId: "engine-a", orgId: "o" },
    });
    const ids = Array.from(
      { length: 250 },
      (_, i) => `many-${String(i).padStart(3, "0")}`,
    );
    await prisma.engineConnection.createMany({
      data: ids.map((id, i) => ({
        id,
        personId: "p-many",
        source: i % 2 ? "gmail" : "microsoft_mail",
        sourceRowId: `row-${id}`,
        accountHash: id,
        epoch: id,
        nextFullListAt: now,
      })),
    });
    // 70 have no reader; 180 have one, the later the id the longer waiting.
    await prisma.engineMailReader.createMany({
      data: ids.slice(70).map((id, i) => ({
        connectionId: id,
        after: now,
        before: now,
        nextReadAt: new Date(now.getTime() - (i + 1) * MINUTE),
      })),
    });
    const found = await findDue(now);
    expect(found).toHaveLength(200);
    expect([...found.slice(0, 70)].sort()).toEqual(ids.slice(0, 70));
    expect(found[70]).toBe(ids[249]);
    expect(found[199]).toBe(ids[249 - 129]);
    await prisma.engineConnection.deleteMany({ where: { id: { in: ids } } });
    await prisma.enginePerson.deleteMany({ where: { id: "p-many" } });
  });
});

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
}

function fill(box: FakeMailbox, count: number) {
  for (let i = 1; i <= count; i++) {
    const id = `m${String(i).padStart(3, "0")}`;
    box.add({
      id,
      internalDate: Date.parse("2026-12-20T10:00:00Z") - i * MINUTE,
      cc: i % 7 === 0 ? "Cc Person <CC@Example.invalid>" : undefined,
      attachments:
        i % 10 === 0
          ? [{ name: `invoice-${id}.pdf` }, { name: "pic.png", inline: true }]
          : [],
    });
  }
}

function expectedIds(box: FakeMailbox) {
  return box
    .kept()
    .flatMap((m) => [
      m.id,
      ...m.attachments
        .filter((x) => !x.inline)
        .map((_, i) => `${m.id}/file/${i + 1}`),
    ])
    .sort();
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

function feedConnection(connection: {
  id: string;
  personId: string;
  sourceRowId: string;
}) {
  return {
    connectionId: connection.id,
    personId: connection.personId,
    userId: "engine-a",
    source: "gmail" as const,
    sourceRowId: connection.sourceRowId,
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
}

async function cleanup() {
  await prisma.engineOutbox.deleteMany();
  await prisma.engineConnection.deleteMany();
  await prisma.enginePerson.deleteMany();
  await prisma.user.deleteMany({ where: { id: { startsWith: "engine-" } } });
}

async function connectionOf(user: string) {
  const c = await prisma.engineConnection.findFirstOrThrow({
    where: { sourceRowId: user, retiredAt: null },
  });
  return c.id;
}

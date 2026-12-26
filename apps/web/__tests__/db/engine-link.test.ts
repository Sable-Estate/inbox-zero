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

import { createHash } from "node:crypto";
import prisma from "@/utils/prisma";
import { FakeEngine, makeItems } from "@/__tests__/helpers/engine-fake";
import { claimLane, enqueueEngineItems, runLane } from "@/utils/engine/outbox";
import { createRunClock } from "@/utils/engine/run-clock";
import { runEngineSync } from "@/utils/engine/run";
import { searchEngine } from "@/utils/engine/search";
import {
  registerEngineFeed,
  unregisterEngineFeed,
  type EngineFeed,
} from "@/utils/engine/feed";
import type { EngineItem } from "@/utils/engine/types";

const users = ["engine-a", "engine-b"];
const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;
let engine: FakeEngine;
let logged: string[];
let accepted: EngineItem[];
let clock = new Date("2026-12-25T10:00:00Z");

vi.setConfig({ testTimeout: 60_000 });

describe.skipIf(!process.env.RUN_DB_TESTS)("Engine link", () => {
  beforeEach(async () => {
    await cleanup();
    settings.ENGINE_URL = "http://engine.invalid";
    settings.ENGINE_SERVICE_KEY = "made-up-service-key";
    settings.ENGINE_CLAIM_KEY = "made-up-claim-key-of-32-characters!!";
    engine = new FakeEngine();
    accepted = [];
    vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
      const response = await engine.fetch(url, init);
      if (url.endsWith("/v1/ingest") && response.ok) {
        const { repeated } = await response.clone().json();
        if (!repeated) accepted.push(...JSON.parse(String(init.body)).items);
      }
      return response;
    });
    logged = [];
    for (const level of ["log", "error", "warn"] as const) {
      vi.spyOn(console, level).mockImplementation((...args) => {
        logged.push(args.join(" "));
      });
    }
    clock = new Date("2026-12-25T10:00:00Z");
    for (const id of users) await seedUser(id);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    for (const s of ["gmail", "dropbox"] as const) unregisterEngineFeed(s);
  });
  afterAll(cleanup);

  it("engine off queues nothing, stores nothing, calls nothing", async () => {
    settings.ENGINE_CLAIM_KEY = undefined;
    const result = await enqueueEngineItems({
      source: "gmail",
      sourceRowId: "engine-a",
      items: makeItems(3),
    });
    expect(result).toEqual({ queued: false, reason: "engine off" });
    expect(await runEngineSync(clock)).toEqual({ engine: "off" });
    await expect(searchEngine("engine-a", {})).rejects.toThrow("engine off");
    expect(await counts()).toEqual({ people: 0, connections: 0, outbox: 0 });
    expect(engine.requests).toHaveLength(0);
  });

  it("a run with nothing to do makes one database query", async () => {
    const raw = vi.spyOn(prisma, "$queryRaw");
    const find = vi.spyOn(prisma.engineOutbox, "findFirst");
    expect(await runEngineSync(clock)).toMatchObject({
      engine: "on",
      sent: 0,
    });
    expect(raw).toHaveBeenCalledTimes(1);
    expect(find).not.toHaveBeenCalled();
  });

  it("sends 250 items as batches, each once, in order", async () => {
    const queued = await queue("engine-a", makeItems(250));
    expect(queued).toMatchObject({ queued: true, batches: 3 });
    await run();
    const batches = engine.ingestRequests();
    expect(batches.map((r) => r.body.items.length)).toEqual([100, 100, 50]);
    expect(
      batches.flatMap((r) => r.body.items.map((i: EngineItem) => i.item_id)),
    ).toEqual(makeItems(250).map((i) => i.item_id));
    expect(new Set(batches.map((r) => r.body.batch_id)).size).toBe(3);
    expect((await link("engine-a")).items).toBe(250);
    expect(await prisma.engineOutbox.count()).toBe(0);
  });

  it("with the engine away, then back: everything arrives once and in order", async () => {
    await queue("engine-a", makeItems(250));
    engine.down = 503;
    await run();
    await run(60 * 1000);
    expect(engine.ingestRequests().length).toBeLessThanOrEqual(2);
    const waiting = await prisma.engineOutbox.findMany({
      orderBy: { seq: "asc" },
    });
    expect(waiting).toHaveLength(3);
    expect(waiting[0].tries).toBeGreaterThan(0);
    expect(waiting[0].nextTryAt.getTime()).toBeGreaterThan(clock.getTime());

    engine.down = null;
    engine.requests = [];
    await run(2 * HOUR);
    const ids = engine
      .ingestRequests()
      .flatMap((r) => r.body.items.map((i: EngineItem) => i.item_id));
    expect(ids).toEqual(makeItems(250).map((i) => i.item_id));
    expect((await link("engine-a")).items).toBe(250);
  });

  it("a lost answer is repeated with the same batch id", async () => {
    await queue("engine-a", makeItems(5));
    engine.loseNextAnswer = true;
    await run();
    expect(await prisma.engineOutbox.count()).toBe(1);
    await run(HOUR);
    const [first, second] = engine.ingestRequests();
    expect(second.body.batch_id).toBe(first.body.batch_id);
    expect((await link("engine-a")).items).toBe(5);
    expect(await prisma.engineOutbox.count()).toBe(0);
  });

  it("a sent row that changed is parked once", async () => {
    await queue("engine-a", makeItems(1));
    const id = makeItems(1)[0].item_id;
    refuseItems(id);
    // Another run took the row on while the engine's answer was on its way.
    let changed = false;
    engine.onRequest = async (r) => {
      if (r.path === "/v1/ingest" && !changed) {
        changed = true;
        await prisma.engineOutbox.updateMany({
          data: { batchId: "changed-meanwhile" },
        });
      }
    };
    await run();
    engine.onRequest = null;
    // The changed row is sent again and parked then: once, with one try.
    const rows = await prisma.engineOutbox.findMany();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ parkedCode: "invalid_ingest", tries: 1 });
  });

  it("one bad item among 99 good ones: 99 arrive in order, one is parked, the next batch goes on", async () => {
    await queue("engine-a", makeItems(150));
    refuseItems("item-37");
    await run();
    const rows = await prisma.engineOutbox.findMany();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      parkedCode: "invalid_ingest",
      parkedItems: [["item-37", 1]],
      body: null,
    });
    expect((await link("engine-a")).items).toBe(149);
    expect(accepted.map((i) => i.item_id)).toEqual(
      makeItems(150)
        .map((i) => i.item_id)
        .filter((id) => id !== "item-37"),
    );
    const sent = engine.ingestRequests().map((r) => r.body.batch_id);
    expect(new Set(sent).size).toBe(sent.length);
    expect(sent.length).toBeLessThan(25);
    expect(logged.some((l) => l.includes("invalid_ingest"))).toBe(true);
    expect(logged.join("\n")).not.toContain("Made-up title");
  });

  it("a batch in which every item is bad ends with each item parked alone", async () => {
    await queue("engine-a", makeItems(100));
    refuseItems(...makeItems(100).map((i) => i.item_id));
    for (let i = 0; i < 4; i++) await run(i * 1000);
    const rows = await prisma.engineOutbox.findMany();
    expect(rows).toHaveLength(100);
    expect(rows.every((r) => r.parkedCode && !r.body)).toBe(true);
  });

  it.each([
    "before",
    "after",
  ])("a stop %s any step of a split loses and doubles nothing", async (when) => {
    refuseItems("item-5");
    let stopped = 0;
    for (let step = 1; ; step++) {
      const prefix = `${when}${step}`;
      engine.forced = [];
      refuseItems(`${prefix}-5`);
      await queue("engine-a", makeItems(8, prefix));
      const stop = stopAtStep(step, when === "after");
      await run().catch(() => null);
      const reached = stop.reached();
      stop.restore();

      const waiting = await prisma.engineOutbox.findMany({
        where: { parkedCode: null },
      });
      const ids = waiting.flatMap((r) =>
        (r.body as { items: EngineItem[] }).items.map((i) => i.item_id),
      );
      expect(new Set(ids).size).toBe(ids.length);

      await run(1000);
      const mine = accepted.filter((i) => i.item_id.startsWith(`${prefix}-`));
      expect(mine.map((i) => i.item_id)).toEqual(
        makeItems(8, prefix)
          .map((i) => i.item_id)
          .filter((id) => id !== `${prefix}-5`),
      );
      const parked = await prisma.engineOutbox.findMany();
      expect(parked.map((r) => r.parkedItems)).toEqual([[[`${prefix}-5`, 1]]]);
      await prisma.engineOutbox.deleteMany();
      if (!reached) break;
      stopped++;
    }
    expect(stopped).toBeGreaterThan(4);
  });

  it("an item with two versions and a removal behind a split batch ends removed", async () => {
    const [item] = makeItems(1, "x");
    const gone: EngineItem = {
      item_id: "x-0",
      kind: "email",
      version: 4,
      op: "delete",
    };
    await queue("engine-a", [
      item as EngineItem,
      ...(makeItems(60) as EngineItem[]),
      { ...item, version: 2 } as EngineItem,
    ]);
    await queue("engine-a", [{ ...item, version: 3 } as EngineItem]);
    await queue("engine-a", [gone]);
    refuseItems("item-30");
    await run();
    expect(
      accepted.filter((i) => i.item_id === "x-0").map((i) => i.version),
    ).toEqual([1, 2, 3, 4]);
    const { connectionId } = await link("engine-a");
    expect(engine.connections.get(connectionId)!.items.get("x-0")!.op).toBe(
      "delete",
    );
    expect((await link("engine-a")).items).toBe(59);
  });

  it("a parked batch keeps no title or address, only ids and versions", async () => {
    await queue("engine-a", [
      {
        ...makeItems(1)[0],
        title: "Secret Title",
        people: [{ address: "boss@example.invalid" }],
      },
    ]);
    engine.forced.push({
      status: 400,
      code: "invalid_ingest",
      match: () => true,
    });
    await run();
    const [row] = await prisma.engineOutbox.findMany();
    expect(row.parkedCode).toBe("invalid_ingest");
    expect(row.body).toBeNull();
    expect(row.parkedItems).toEqual([["item-0", 1]]);
    const text = JSON.stringify(row);
    expect(text).not.toContain("Secret Title");
    expect(text).not.toContain("boss@example.invalid");
  });

  it("an unknown field in an item is not sent, nested ones either", async () => {
    await queue("engine-a", [
      {
        ...makeItems(1)[0],
        snippet: "text",
        reader_note: "x",
        people: [{ address: "a@example.invalid", token: "t" }],
        dates: { sent_at: "2026-01-01T00:00:00Z", extra: "e" },
      } as EngineItem,
    ]);
    await run();
    const [sent] = engine.ingestRequests()[0].body.items;
    expect(sent).toEqual({
      item_id: "item-0",
      kind: "email",
      version: 1,
      op: "upsert",
      title: "Made-up title item 0",
      people: [{ address: "a@example.invalid" }],
      dates: { sent_at: "2026-01-01T00:00:00Z" },
    });
  });

  it("parked rows go after 30 days and the run answer counts them", async () => {
    await queue("engine-a", makeItems(1));
    engine.forced.push({
      status: 400,
      code: "invalid_ingest",
      match: () => true,
    });
    expect(await run()).toMatchObject({ parked: 0 });
    expect(await run(1000)).toMatchObject({ parked: 1 });
    expect(await run(31 * 24 * HOUR)).toMatchObject({ parked: 0 });
    expect(await prisma.engineOutbox.count()).toBe(0);
  });

  it("a reused batch id with other data is sent again under new ids", async () => {
    await queue("engine-a", makeItems(3));
    await run();
    const sent = engine.ingestRequests()[0].body;
    await queue("engine-a", makeItems(2, "other"));
    await prisma.engineOutbox.updateMany({
      data: { batchId: sent.batch_id },
    });
    await run(1000);
    expect(await prisma.engineOutbox.count()).toBe(0);
    expect((await link("engine-a")).items).toBe(5);
  });

  it("401 pauses that connection, keeps its batches, and goes on after the repair", async () => {
    await queue("engine-a", makeItems(250));
    await queue("engine-b", makeItems(5, "other"));
    engine.forced.push({
      status: 401,
      code: "invalid_credentials",
      match: (r) =>
        r.path === "/v1/ingest" && r.body.items[0].item_id.startsWith("item-"),
    });
    await run();
    expect(
      await prisma.engineOutbox.count({ where: { parkedCode: null } }),
    ).toBe(3);
    expect((await link("engine-b")).items).toBe(5);
    expect(logged.some((l) => l.includes("credentials"))).toBe(true);

    await run(30 * 60 * 1000);
    expect(
      engine
        .ingestRequests()
        .filter((r) => r.body.items[0].item_id === "item-0"),
    ).toHaveLength(1);

    engine.forced = [];
    await run(HOUR + 60 * 1000);
    expect((await link("engine-a")).items).toBe(250);
    expect(await prisma.engineOutbox.count()).toBe(0);
  });

  it("two runs at the same moment send each batch once, in order", async () => {
    await queue("engine-a", makeItems(350));
    await queue("engine-b", makeItems(150, "b"));
    engine.slowMs = 5;
    await Promise.all([runEngineSync(clock), runEngineSync(clock)]);
    const sent = engine.ingestRequests().map((r) => r.body.batch_id);
    expect(new Set(sent).size).toBe(sent.length);
    expect(sent).toHaveLength(6);
    const a = (await link("engine-a")).connectionId;
    const order = engine
      .ingestRequests()
      .filter((r) => r.body.connection_id === a)
      .flatMap((r) => r.body.items.map((i: EngineItem) => i.item_id));
    expect(order).toEqual(makeItems(350).map((i) => i.item_id));
  });

  it("another person's claim never finds the items", async () => {
    await queue("engine-a", [{ ...makeItems(1)[0], title: "Quarterly plan" }]);
    await queue("engine-b", [
      { ...makeItems(1, "b")[0], title: "Holiday photos" },
    ]);
    await run();
    expect(
      (await searchEngine("engine-a", { query: "plan" })).items,
    ).toHaveLength(1);
    expect(
      (await searchEngine("engine-b", { query: "plan" })).items,
    ).toHaveLength(0);
    expect(
      (await searchEngine("engine-b", { query: "photos" })).items,
    ).toHaveLength(1);
  });

  it("a deleted mailbox gives a removal, leaves no unsent body, and its results vanish at once", async () => {
    await queue("engine-a", makeItems(3));
    await run();
    await queue("engine-a", makeItems(3, "later"));
    const old = await link("engine-a");
    await prisma.emailAccount.delete({ where: { id: "engine-a" } });
    expect(await searchEngine("engine-a", {})).toMatchObject({ items: [] });
    await run();
    expect(engine.connections.get(old.connectionId)?.hidden).toBe(true);
    expect(await counts()).toMatchObject({ connections: 0, outbox: 0 });
  });

  it("a deleted user (rows cascaded away) gives a person removal and no unsent body", async () => {
    await queue("engine-a", makeItems(3));
    await run();
    await queue("engine-a", makeItems(3, "later"));
    const old = await link("engine-a");
    await prisma.user.delete({ where: { id: "engine-a" } });
    await run();
    expect(engine.removedPeople.has(old.personId)).toBe(true);
    expect(await prisma.engineOutbox.count()).toBe(0);
    expect(
      await prisma.enginePerson.count({ where: { userId: "engine-a" } }),
    ).toBe(0);
  });

  it("a disconnected drive, and a Google Drive or Dropbox link that goes away, are removed", async () => {
    await prisma.driveConnection.create({
      data: {
        id: "drv",
        provider: "google",
        email: "a@example.invalid",
        emailAccountId: "engine-a",
      },
    });
    await prisma.storageConnection.create({
      data: {
        id: "dbx",
        provider: "dropbox",
        email: "a@example.invalid",
        providerAccountId: "dbid",
        emailAccountId: "engine-a",
      },
    });
    await queue("engine-a", makeItems(2), "google_drive", "drv");
    await queue("engine-a", makeItems(2), "dropbox", "dbx");
    await run();
    await queue("engine-a", makeItems(2, "more"), "google_drive", "drv");
    const rows = await prisma.engineConnection.findMany({
      where: { source: { in: ["google_drive", "dropbox"] } },
    });
    expect(rows).toHaveLength(2);

    await prisma.driveConnection.update({
      where: { id: "drv" },
      data: { isConnected: false },
    });
    await prisma.storageConnection.delete({ where: { id: "dbx" } });
    await run();
    for (const r of rows)
      expect(engine.connections.get(r.id)?.hidden).toBe(true);
    expect(await prisma.engineOutbox.count()).toBe(0);
    expect(
      await prisma.engineConnection.count({
        where: { source: { in: ["google_drive", "dropbox"] } },
      }),
    ).toBe(0);
  });

  it("the same mailbox linked to another provider account gets new ids and finds none of the old items", async () => {
    await queue("engine-a", [
      { ...makeItems(1)[0], title: "Old account mail" },
    ]);
    await run();
    const old = await link("engine-a");
    expect(
      (await searchEngine("engine-a", { query: "old" })).items,
    ).toHaveLength(1);

    const { accountId } = await prisma.emailAccount.findUniqueOrThrow({
      where: { id: "engine-a" },
    });
    await prisma.account.update({
      where: { id: accountId },
      data: { providerAccountId: "another-google-account" },
    });
    await run();
    await queue("engine-a", [
      { ...makeItems(1, "new")[0], title: "New account mail" },
    ]);
    await run(1000);
    const fresh = await link("engine-a");
    expect(fresh.connectionId).not.toBe(old.connectionId);
    expect(fresh.epoch).not.toBe(old.epoch);
    expect(engine.connections.get(old.connectionId)?.hidden).toBe(true);
    expect(
      (await searchEngine("engine-a", { query: "old" })).items,
    ).toHaveLength(0);
    expect(
      (await searchEngine("engine-a", { query: "new" })).items,
    ).toHaveLength(1);
  });

  it("a person who joins an organization gets a new identity", async () => {
    await queue("engine-a", makeItems(2));
    await run();
    const old = await link("engine-a");
    expect(old.orgId).toMatch(/^private-/);
    await prisma.organization.create({
      data: { id: "engine-org", name: "Org", slug: "engine-org" },
    });
    await prisma.member.create({
      data: { organizationId: "engine-org", emailAccountId: "engine-a" },
    });
    await run();
    // Changing the company keeps what was shared: the person left, was not erased.
    expect(engine.projects.leftPeople.has(old.personId)).toBe(true);
    expect(engine.removedPeople.has(old.personId)).toBe(false);
    await queue("engine-a", makeItems(2, "again"));
    await run(1000);
    const fresh = await link("engine-a");
    expect(fresh).toMatchObject({ orgId: "engine-org" });
    expect(fresh.personId).not.toBe(old.personId);
    expect(fresh.connectionId).not.toBe(old.connectionId);
    expect(
      (await searchEngine("engine-a", { query: "made" })).items.every((i) =>
        i.item_id.startsWith("again"),
      ),
    ).toBe(true);
  });

  it("a repaired sign-in keeps the identity and starts a full list at once", async () => {
    const feed = fakeFeed(makeItems(4));
    registerEngineFeed("gmail", feed);
    await run(); // links the mailbox, lists, sends
    await run(1000);
    const before = await link("engine-a");
    expect(before.items).toBe(4);

    const accountId = (
      await prisma.emailAccount.findUniqueOrThrow({
        where: { id: "engine-a" },
      })
    ).accountId;
    await prisma.account.update({
      where: { id: accountId },
      data: { disconnectedAt: clock },
    });
    await run(2000);
    expect((await link("engine-a")).signedOut).toBe(true);
    await prisma.account.update({
      where: { id: accountId },
      data: { disconnectedAt: null },
    });
    feed.items = makeItems(5); // changed meanwhile
    await run(3000);
    await run(4000);
    const after = await link("engine-a");
    expect(after).toMatchObject({
      connectionId: before.connectionId,
      epoch: before.epoch,
      personId: before.personId,
    });
    expect(after.items).toBe(5);
  });

  it("a full list finds one missing item and sends it; a changed generation restarts with a new id", async () => {
    await queue("engine-a", makeItems(4));
    await run();
    const feed = fakeFeed(makeItems(250));
    registerEngineFeed("gmail", feed);
    const { connectionId } = await link("engine-a");
    let bumped = false;
    feed.beforePage = (page) => {
      if (page === 1 && !bumped) {
        bumped = true;
        engine.connections.get(connectionId)!.generation++;
      }
    };
    await run(1000);
    await run(HOUR + 2000); // a new list starts at most once an hour
    const ids = new Set(
      engine.requests
        .filter(
          (r) =>
            r.path === "/v1/reconcile" && r.body.connection_id === connectionId,
        )
        .map((r) => r.body.reconcile_id),
    );
    expect(ids.size).toBe(2);
    expect((await link("engine-a")).items).toBe(250);
  });

  it("a list that breaks off is abandoned, never finished half", async () => {
    await queue("engine-a", makeItems(2));
    await run();
    const feed = fakeFeed(makeItems(250));
    feed.beforePage = (page) => {
      if (page === 1) throw new Error("reader failed on Secret Title");
    };
    registerEngineFeed("gmail", feed);
    await run(1000);
    expect(
      engine.requests.filter((r) => r.path === "/v1/reconcile" && r.body.final),
    ).toHaveLength(0);
    const conn = await prisma.engineConnection.findFirstOrThrow({
      where: { source: "gmail" },
    });
    expect(conn.nextFullListAt.getTime()).toBeGreaterThan(
      clock.getTime() + 1000,
    );
    expect(await prisma.engineOutbox.count()).toBe(0);
    expect(logged.join("\n")).not.toContain("Secret Title");
  });

  it("a run slower than the lease is not overtaken, and one that lost the lane sends nothing more", async () => {
    await queue("engine-a", makeItems(250));
    const { connectionId } = await link("engine-a");
    let elapsed = 0;
    let other: { skipped: boolean } | null = null;
    engine.onRequest = async (r) => {
      if (r.path !== "/v1/ingest" || other) return;
      elapsed += 3 * 60 * 1000;
      if (engine.ingestRequests().length === 2) {
        const later = new Date(clock.getTime() + elapsed);
        other = await runLane(
          connectionId,
          createRunClock(later, () => 0),
        );
      }
    };
    await runEngineSync(
      clock,
      createRunClock(clock, () => elapsed, Number.POSITIVE_INFINITY),
    );
    expect(other).toMatchObject({ skipped: true });
    expect(engine.ingestRequests()).toHaveLength(3);

    await queue("engine-a", makeItems(250, "second"));
    engine.requests = [];
    engine.onRequest = async () => {
      await prisma.engineConnection.update({
        where: { id: connectionId },
        data: { leaseUntil: new Date(clock.getTime() + 999 * HOUR) },
      });
    };
    await run(HOUR);
    expect(engine.ingestRequests()).toHaveLength(1);
  });

  it("a run stops by itself when its time is used and the next one goes on", async () => {
    await queue("engine-a", makeItems(350));
    let elapsed = 0;
    engine.onRequest = () => {
      elapsed += 100 * 1000;
    };
    await runEngineSync(
      clock,
      createRunClock(clock, () => elapsed, 240_000),
    );
    expect(engine.ingestRequests()).toHaveLength(3);
    expect(await prisma.engineOutbox.count()).toBe(1);
  });

  it("a list of 40 pages stopped after page 15 goes on at page 16 with the same id and ends complete", async () => {
    await queue("engine-a", makeItems(4));
    await run();
    const feed = fakeFeed(makeItems(4000));
    registerEngineFeed("gmail", feed);
    let elapsed = 0;
    feed.beforePage = () => {
      elapsed += 10_000;
    };
    await runEngineSync(
      new Date(clock.getTime() + 1000),
      createRunClock(clock, () => elapsed, 160_000),
    );
    const { connectionId } = await link("engine-a");
    const paused = await prisma.engineConnection.findUniqueOrThrow({
      where: { id: connectionId },
    });
    expect(paused).toMatchObject({ listPage: 16, listCursor: "16" });
    expect(paused.listId).toBeTruthy();
    expect(paused.holdUntil!.getTime()).toBeGreaterThan(clock.getTime());

    await run(5 * 60 * 1000);
    const pages = reconciles(connectionId).map((r) => [
      r.body.reconcile_id,
      r.body.page,
    ]);
    expect(new Set(pages.map(([id]) => id)).size).toBe(1);
    expect(pages.map(([, page]) => page)).toEqual(
      Array.from({ length: 40 }, (_, i) => i),
    );
    expect(reconciles(connectionId).filter((r) => r.body.final)).toHaveLength(
      1,
    );
    expect((await link("engine-a")).items).toBe(4000);
    const done = await prisma.engineConnection.findUniqueOrThrow({
      where: { id: connectionId },
    });
    expect(done).toMatchObject({
      listId: null,
      holdUntil: null,
      listFailed: 0,
    });
  });

  it("a regular send between two pages makes the next page restart, and the list starts over with a new id", async () => {
    await queue("engine-a", makeItems(4));
    await run();
    const feed = fakeFeed([...makeItems(250), ...makeItems(1, "new")]);
    registerEngineFeed("gmail", feed);
    let elapsed = 0;
    feed.beforePage = () => {
      elapsed += 10_000;
    };
    await runEngineSync(
      new Date(clock.getTime() + 1000),
      createRunClock(clock, () => elapsed, 10_000),
    );
    const { connectionId } = await link("engine-a");
    await queue("engine-a", makeItems(1, "new"));
    // the hold is over, and another run sends it
    await runLane(
      connectionId,
      createRunClock(new Date(clock.getTime() + 11 * 60 * 1000), () => 0),
    );
    await run(12 * 60 * 1000);
    const afterRestart = await prisma.engineConnection.findUniqueOrThrow({
      where: { id: connectionId },
    });
    expect(afterRestart).toMatchObject({ listId: null, listFailed: 1 });
    expect(reconciles(connectionId).filter((r) => r.body.final)).toHaveLength(
      0,
    );

    await run(HOUR + 13 * 60 * 1000);
    const ids = new Set(
      reconciles(connectionId).map((r) => r.body.reconcile_id),
    );
    expect(ids.size).toBe(2);
    expect((await link("engine-a")).items).toBe(251);
  });

  it("new items wait 10 minutes at most behind a paused list", async () => {
    await queue("engine-a", makeItems(4));
    await run();
    const feed = fakeFeed(makeItems(250));
    registerEngineFeed("gmail", feed);
    let elapsed = 0;
    feed.beforePage = () => {
      elapsed += 10_000;
    };
    await runEngineSync(
      new Date(clock.getTime() + 1000),
      createRunClock(clock, () => elapsed, 10_000),
    );
    await queue("engine-a", makeItems(1, "new"));
    feed.beforePage = () => {
      throw new Error("reader failed");
    };
    engine.requests = [];
    await run(5 * 60 * 1000);
    expect(engine.ingestRequests()).toHaveLength(0);
    await run(11 * 60 * 1000);
    expect(engine.ingestRequests()).toHaveLength(1);
  });

  it("three lists that could not end hold the lane for an hour and log the connection id only", async () => {
    await queue("engine-a", makeItems(4));
    await run();
    const feed = fakeFeed(makeItems(250));
    registerEngineFeed("gmail", feed);
    const { connectionId } = await link("engine-a");
    let at = 1000;
    for (let i = 0; i < 3; i++) {
      engine.connections.get(connectionId)!.generation = 0;
      let bumped = false;
      feed.beforePage = (page) => {
        if (page === 1 && !bumped) {
          bumped = true;
          engine.connections.get(connectionId)!.generation++;
        }
      };
      await run(at);
      at += HOUR + 1000;
    }
    const held = await prisma.engineConnection.findUniqueOrThrow({
      where: { id: connectionId },
    });
    expect(held.listFailed).toBe(3);
    expect(held.holdUntil!.getTime()).toBeGreaterThan(
      clock.getTime() + at - HOUR,
    );
    const errors = logged.filter((l) => l.includes("could not end"));
    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain(connectionId);
  });

  it("a refused item leaves one parked row and is sent on days 0, 1, 3, 7, 15, 31; a newer version at once", async () => {
    await queue("engine-a", makeItems(4));
    await run();
    const { connectionId } = await link("engine-a");
    const parkedRows = () =>
      prisma.engineOutbox.findMany({
        where: { connectionId, parkedCode: { not: null } },
      });
    const feed = fakeFeed([...makeItems(4), ...makeItems(1, "bad")]);
    registerEngineFeed("gmail", feed);
    engine.forced.push({
      status: 400,
      code: "invalid_ingest",
      match: (r) =>
        r.path === "/v1/ingest" &&
        r.body.items.some((i: EngineItem) => i.item_id === "bad-0"),
    });
    const badSent = () =>
      engine
        .ingestRequests()
        .filter((r) => r.body.connection_id === connectionId)
        .flatMap((r) => r.body.items as EngineItem[])
        .filter((i) => i.item_id === "bad-0")
        .map((i) => i.version);
    // A daily list every 25 hours; the item is sent on days 0, 1, 3, 7, 15, 31.
    for (let day = 0; day <= 32; day++) await run(1000 + day * 25 * HOUR);
    expect(badSent()).toHaveLength(6);
    const rows = await parkedRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]!.tries).toBe(6);

    feed.items = [...makeItems(4), ...makeItems(1, "bad", 2)];
    await run(1000 + 33 * 25 * HOUR);
    expect(badSent().at(-1)).toBe(2);
    const after = await parkedRows();
    expect(after).toHaveLength(1);
    expect(after[0]!.tries).toBe(7);
  });

  it("a list paused for 11 minutes with a due batch sends the batch first, and ends complete with new mail in every run", async () => {
    await queue("engine-a", makeItems(4));
    await run();
    const { connectionId } = await link("engine-a");
    const feed = fakeFeed(makeItems(1500));
    registerEngineFeed("gmail", feed);
    let elapsed = 0;
    feed.beforePage = () => {
      elapsed += 60_000;
    };
    // Three pages in each run, so the list needs more than ten minutes.
    const pass = (at: number) => {
      elapsed = 0;
      const start = new Date(clock.getTime() + at);
      return runEngineSync(
        start,
        createRunClock(start, () => elapsed, 180_000),
      );
    };
    await pass(1000);
    const paused = await connection(connectionId);
    expect(paused.listPage).toBe(3);
    await pass(5 * MINUTE);
    // Another page does not move the end of the hold.
    expect((await connection(connectionId)).holdUntil).toEqual(
      paused.holdUntil,
    );

    await queue("engine-a", makeItems(1, "new"));
    engine.requests = [];
    await pass(9 * MINUTE);
    expect(engine.ingestRequests()).toHaveLength(0);
    engine.requests = [];
    await pass(12 * MINUTE);
    expect(engine.requests[0].path).toBe("/v1/ingest");
    expect(engine.requests[1].path).toBe("/v1/reconcile");

    let at = 17 * MINUTE;
    let longestWait = 0;
    for (let i = 0; i < 100; i++, at += 5 * MINUTE) {
      await enqueueEngineItems({
        source: "gmail",
        sourceRowId: "engine-a",
        items: makeItems(1, `mail${i}`) as EngineItem[],
        now: new Date(clock.getTime() + at),
      });
      await pass(at);
      const oldest = await prisma.engineOutbox.findFirst({
        orderBy: { nextTryAt: "asc" },
      });
      if (oldest) {
        longestWait = Math.max(
          longestWait,
          clock.getTime() + at - oldest.nextTryAt.getTime(),
        );
      }
      if ((await connection(connectionId)).lastFullListAt) break;
    }
    expect((await connection(connectionId)).lastFullListAt).toBeTruthy();
    expect(longestWait).toBeLessThanOrEqual(HOUR);
    await run(at + MINUTE);
    const visible = engine.visibleItems(connectionId).map((i) => i.item_id);
    expect(visible).toEqual(
      expect.arrayContaining(makeItems(1500).map((i) => i.item_id)),
    );
    expect(await prisma.engineListItem.count()).toBe(0);
  });

  it("a feed read of 6 minutes during which another run takes the lane makes no engine call afterwards", async () => {
    await queue("engine-a", makeItems(4));
    await run();
    const { connectionId } = await link("engine-a");
    await onlyFirstUser();
    let readEnds = 6 * MINUTE + 1000;
    const slow = async () => {
      const taken = await claimLane(
        connectionId,
        new Date(clock.getTime() + readEnds),
      );
      expect(taken).not.toBeNull();
    };
    const feed = fakeFeed(makeItems(250));
    registerEngineFeed("gmail", feed);
    feed.beforePage = slow;
    engine.requests = [];
    await run(1000);
    expect(engine.requests).toHaveLength(0);

    // The same while the wanted items are read: nothing is queued.
    feed.beforePage = () => {};
    feed.beforeRead = slow;
    readEnds = 36 * MINUTE;
    await run(30 * MINUTE);
    expect(engine.ingestRequests()).toHaveLength(0);
    expect(await prisma.engineOutbox.count()).toBe(0);
    expect(await prisma.engineListItem.count()).toBe(246);

    feed.beforeRead = () => {};
    await run(HOUR);
    expect((await link("engine-a")).items).toBe(250);
  });

  it("100 due health checks of 15 seconds stop within the budget, and the rest come first next time", async () => {
    await prisma.user.deleteMany({ where: { id: { in: users } } });
    registerEngineFeed("gmail", fakeFeed([]));
    await seedLinks(100);
    let elapsed = 0;
    engine.onRequest = () => {
      elapsed += 15_000;
    };
    const checked = () =>
      engine.requests
        .filter((r) => r.path === "/v1/health/feeds")
        .map((r) => r.person);
    let at = 0;
    for (let i = 1; i <= 7; i++) {
      elapsed = 0;
      const start = new Date(clock.getTime() + at);
      await runEngineSync(
        start,
        createRunClock(start, () => elapsed, 240_000),
      );
      expect(elapsed).toBeLessThanOrEqual(240_000);
      expect(checked()).toHaveLength(Math.min(i * 16, 100));
      at += 5 * MINUTE;
    }
    expect(new Set(checked()).size).toBe(100);
  });

  it("a run without time left retires and links nothing, and the next one does", async () => {
    await queue("engine-a", makeItems(2));
    await prisma.emailAccount.delete({ where: { id: "engine-a" } });
    registerEngineFeed("gmail", fakeFeed([]));
    const used = createRunClock(clock, () => 240_000, 240_000);
    expect(await runEngineSync(clock, used)).toMatchObject({ retired: 0 });
    expect(await counts()).toMatchObject({ people: 1, connections: 1 });
    expect(await run()).toMatchObject({ retired: 1 });
    expect(
      await prisma.enginePerson.count({ where: { userId: "engine-b" } }),
    ).toBe(1);
  });

  it("one relink id that throws is counted and the other mailbox, the due lane and the rest still go", async () => {
    await seedUser("engine-c");
    await queue("engine-b", makeItems(2, "b"));
    registerEngineFeed("gmail", fakeFeed([]));
    failPersonCreate((userId) => userId === "engine-a");

    const result = await run();

    expect(result.failed).toBe(1);
    expect(
      await prisma.enginePerson.count({ where: { userId: "engine-c" } }),
    ).toBe(1);
    expect(
      await prisma.enginePerson.count({ where: { userId: "engine-a" } }),
    ).toBe(0);
    expect(accepted.map((i) => i.item_id)).toEqual(
      makeItems(2, "b").map((i) => i.item_id),
    );
  });

  it("100 relink ids that always fail do not keep a good one waiting", async () => {
    await prisma.user.deleteMany({ where: { id: { in: users } } });
    registerEngineFeed("gmail", fakeFeed([]));
    const bad = Array.from(
      { length: 100 },
      (_, i) => `engine-bad-${String(i).padStart(3, "0")}`,
    );
    await seedMailboxes(bad);
    await seedMailboxes(["engine-good"]);
    failPersonCreate((userId) => userId.startsWith("engine-bad-"));

    let linked = false;
    for (let pass = 0; pass < 6 && !linked; pass++) {
      await run(pass * MINUTE);
      linked =
        (await prisma.enginePerson.count({
          where: { userId: "engine-good" },
        })) === 1;
    }
    expect(linked).toBe(true);
  });

  it("a removal answered 400 is tried again with a growing wait, and other connections' removals go out", async () => {
    await queue("engine-a", makeItems(2));
    await queue("engine-b", makeItems(2, "b"));
    await run();
    const a = (await link("engine-a")).connectionId;
    const b = (await link("engine-b")).connectionId;
    await prisma.emailAccount.deleteMany({ where: { id: { in: users } } });
    engine.forced.push({
      status: 400,
      code: "bad_removal",
      match: (r) => r.method === "DELETE" && r.path.endsWith(a),
    });
    await run(1000);
    expect(engine.connections.get(b)!.hidden).toBe(true);
    const waits: number[] = [];
    for (let i = 0; i < 3; i++) {
      const [row, ...others] = await prisma.engineOutbox.findMany();
      expect(others).toHaveLength(0);
      expect(row).toMatchObject({
        kind: "remove_connection",
        parkedCode: null,
        tries: i + 1,
      });
      waits.push(row.nextTryAt.getTime());
      await runEngineSync(row.nextTryAt);
    }
    expect(waits[2] - waits[1]).toBeGreaterThan(waits[1] - waits[0]);
    expect(logged.some((l) => l.includes("bad_removal"))).toBe(true);
    expect(logged.join("\n")).not.toContain(a);

    engine.forced = [];
    await run(HOUR);
    expect(engine.connections.get(a)!.hidden).toBe(true);
    expect(await counts()).toMatchObject({ connections: 0, outbox: 0 });
  });

  it("a list of 20,000 missing items writes each id once and queues nothing before its final page", async () => {
    await onlyFirstUser();
    const feed = fakeFeed(makeItems(20_000));
    registerEngineFeed("gmail", feed);
    const write = vi.spyOn(prisma.engineListItem, "createMany");
    const queuedEarly: number[] = [];
    engine.onRequest = async (r) => {
      if (r.path === "/v1/reconcile")
        queuedEarly.push(await prisma.engineOutbox.count());
    };
    await run();
    const written = write.mock.calls.flatMap(([args]) =>
      (args!.data as { itemId: string }[]).map((i) => i.itemId),
    );
    expect(written).toHaveLength(20_000);
    expect(new Set(written).size).toBe(20_000);
    expect(queuedEarly.length).toBeGreaterThanOrEqual(200);
    expect(Math.max(...queuedEarly)).toBe(0);
    expect(await prisma.engineListItem.count()).toBe(0);
    for (let i = 1; i < 5; i++) await run(i * 5 * MINUTE);
    expect((await link("engine-a")).items).toBe(20_000);
  }, 120_000);

  it("a page asked again after a stop, and a restarted list, leave no double or old rows", async () => {
    await queue("engine-a", makeItems(4));
    await run();
    const { connectionId } = await link("engine-a");
    const feed = fakeFeed(makeItems(250));
    registerEngineFeed("gmail", feed);
    // Stop between the rows of page 0 and the saved place in the list.
    const save = vi
      .spyOn(prisma.engineListItem, "createMany")
      .mockImplementationOnce((async (args: never) => {
        await prisma.engineListItem.createManyAndReturn(args);
        throw new Error("stopped");
      }) as never);
    await run(1000);
    save.mockRestore();
    expect(await prisma.engineListItem.count()).toBe(96);

    feed.beforePage = (page) => {
      if (page === 1) engine.connections.get(connectionId)!.generation++;
    };
    await run(HOUR + 2000); // starts again, and breaks at page 1
    expect((await connection(connectionId)).listFailed).toBe(1);
    expect(await prisma.engineListItem.count()).toBe(0);
    feed.beforePage = () => {};
    await run(3 * HOUR);
    expect((await link("engine-a")).items).toBe(250);
  });

  it("a stop while the wanted items are queued neither loses nor doubles one", async () => {
    await queue("engine-a", makeItems(4));
    await run();
    await onlyFirstUser();
    const feed = fakeFeed(makeItems(350));
    registerEngineFeed("gmail", feed);
    let reads = 0;
    feed.beforeRead = () => {
      if (++reads === 2) throw new Error("stopped");
    };
    await run(1000);
    await run(2 * HOUR);
    const ids = accepted.map((i) => i.item_id);
    expect(ids).toHaveLength(350);
    expect(new Set(ids).size).toBe(350);
  });

  it("with 150 due lanes and 100 per run, every lane is served within two runs", async () => {
    const links = await seedLinks(150);
    await prisma.engineOutbox.createMany({
      data: links.map((l, i) => ({
        ...l,
        kind: "batch",
        body: { items: makeItems(1) },
        batchId: `many-${i}`,
        // the longest wait belongs to the highest ids
        nextTryAt: new Date(clock.getTime() - i * 1000),
      })),
    });
    const served = () =>
      engine.ingestRequests().map((r) => r.body.batch_id as string);
    await run();
    expect(served()).toEqual(
      Array.from({ length: 100 }, (_, i) => `many-${149 - i}`),
    );
    await run(1000);
    expect(new Set(served()).size).toBe(150);
  });

  it("a search with a waiting removal sends it first, and the counts are right", async () => {
    await prisma.driveConnection.create({
      data: {
        id: "drv",
        provider: "google",
        email: "a@example.invalid",
        emailAccountId: "engine-a",
      },
    });
    await queue("engine-a", makeItems(2));
    await queue("engine-a", makeItems(3, "drive"), "google_drive", "drv");
    await run();
    expect(
      (await searchEngine("engine-a", {})).groups?.map((g) => g.count).sort(),
    ).toEqual([2, 3]);

    await prisma.driveConnection.update({
      where: { id: "drv" },
      data: { isConnected: false },
    });
    engine.forced.push({
      status: 503,
      code: "storage_unavailable",
      match: (r) => r.method === "DELETE",
    });
    await run(1000);
    expect(
      await prisma.engineOutbox.count({
        where: { kind: "remove_connection" },
      }),
    ).toBe(1);

    const unavailable = await searchEngine("engine-a", {});
    expect(unavailable.groups).toBeNull();
    expect(unavailable.items).toHaveLength(2);

    engine.forced = [];
    await prisma.engineOutbox.updateMany({
      data: { nextTryAt: new Date(0) },
    });
    engine.requests = [];
    const result = await searchEngine("engine-a", {});
    expect(engine.requests[0].method).toBe("DELETE");
    expect(result.groups).toEqual([
      { source: "gmail", kind: "email", count: 2 },
    ]);
    expect(result.items).toHaveLength(2);
  });

  it("logs carry no title, address or key", async () => {
    await queue("engine-a", [
      {
        ...makeItems(1)[0],
        title: "Secret Title",
        people: [{ address: "boss@example.invalid" }],
      },
    ]);
    engine.forced.push({
      status: 400,
      code: "invalid_ingest",
      match: () => true,
    });
    await run();
    engine.forced = [
      { status: 401, code: "invalid_credentials", match: () => true },
    ];
    await queue("engine-a", makeItems(1, "x"));
    await run(1000);
    const text = logged.join("\n");
    expect(text.length).toBeGreaterThan(0);
    for (const secret of [
      "Secret Title",
      "boss@example.invalid",
      "made-up-service-key",
      "made-up-claim-key",
      "engine.invalid",
    ]) {
      expect(text).not.toContain(secret);
    }
  });
});

function reconciles(connectionId: string) {
  return engine.requests.filter(
    (r) => r.path === "/v1/reconcile" && r.body.connection_id === connectionId,
  );
}

function refuseItems(...ids: string[]) {
  const refused = new Set(ids);
  engine.forced.push({
    status: 400,
    code: "invalid_ingest",
    match: (r) =>
      r.path === "/v1/ingest" &&
      r.body.items.some((i: EngineItem) => refused.has(i.item_id)),
  });
}

// Breaks the run at its nth write to the outbox, before or after the write.
function stopAtStep(step: number, after: boolean) {
  let seen = 0;
  const targets = [
    [prisma.engineOutbox, "updateMany"],
    [prisma.engineOutbox, "deleteMany"],
    [prisma, "$executeRaw"],
  ] as [Record<string, (...args: unknown[]) => Promise<unknown>>, string][];
  const spies = targets.map(([target, method]) => {
    const original = target[method].bind(target);
    return vi
      .spyOn(target, method)
      .mockImplementation(async (...args: unknown[]) => {
        const stopHere = ++seen === step;
        if (stopHere && !after) throw new Error("stopped");
        const result = await original(...args);
        if (stopHere) throw new Error("stopped");
        return result;
      });
  });
  return {
    reached: () => seen >= step,
    restore: () => {
      for (const spy of spies) spy.mockRestore();
    },
  };
}

function connection(id: string) {
  return prisma.engineConnection.findUniqueOrThrow({ where: { id } });
}

// Many linked mailboxes, each with a due health check and no due list.
async function seedLinks(count: number) {
  const ids = Array.from(
    { length: count },
    (_, i) => `engine-many-${String(i).padStart(3, "0")}`,
  );
  await prisma.user.createMany({
    data: ids.map((id) => ({ id, email: `${id}@example.invalid` })),
  });
  await prisma.account.createMany({
    data: ids.map((id) => ({
      id,
      userId: id,
      provider: "google",
      providerAccountId: id,
    })),
  });
  await prisma.emailAccount.createMany({
    data: ids.map((id) => ({
      id,
      email: `${id}@example.invalid`,
      userId: id,
      accountId: id,
    })),
  });
  await prisma.enginePerson.createMany({
    data: ids.map((id, i) => ({
      id: `p-${id}`,
      userId: id,
      orgId: "private-made-up",
      nextHealthAt: new Date(clock.getTime() - i * 1000),
    })),
  });
  await prisma.engineConnection.createMany({
    data: ids.map((id) => ({
      id: `c-${id}`,
      personId: `p-${id}`,
      source: "gmail",
      sourceRowId: id,
      accountHash: createHash("sha256").update(`mail:${id}`).digest("hex"),
      epoch: `e-${id}`,
      nextFullListAt: new Date(clock.getTime() + 1000 * HOUR),
    })),
  });
  return ids.map((id) => ({ personId: `p-${id}`, connectionId: `c-${id}` }));
}

async function run(afterMs = 0) {
  return runEngineSync(new Date(clock.getTime() + afterMs));
}

function queue(
  user: string,
  items: EngineItem[],
  source = "gmail",
  rowId = user,
) {
  return enqueueEngineItems({
    source: source as never,
    sourceRowId: rowId,
    items,
    now: clock,
  });
}

async function link(user: string) {
  const person = await prisma.enginePerson.findFirstOrThrow({
    where: { userId: user, retiredAt: null },
  });
  const connection = await prisma.engineConnection.findFirstOrThrow({
    where: { personId: person.id, source: "gmail", retiredAt: null },
  });
  return {
    personId: person.id,
    orgId: person.orgId,
    connectionId: connection.id,
    epoch: connection.epoch,
    signedOut: connection.signedOut,
    items: engine.visibleItems(connection.id).length,
  };
}

async function counts() {
  return {
    people: await prisma.enginePerson.count(),
    connections: await prisma.engineConnection.count(),
    outbox: await prisma.engineOutbox.count(),
  };
}

function fakeFeed(initial: EngineItem[]) {
  const feed = {
    items: initial,
    beforePage: (_page: number): Promise<void> | void => {},
    beforeRead: (): Promise<void> | void => {},
    async listItems(_c: unknown, cursor: string | null) {
      const page = cursor ? Number(cursor) : 0;
      await feed.beforePage(page);
      const slice = feed.items.slice(page * 100, page * 100 + 100);
      return {
        items: slice.map((i) => ({ itemId: i.item_id, version: i.version })),
        nextCursor:
          (page + 1) * 100 < feed.items.length ? String(page + 1) : null,
      };
    },
    async readItems(_c: unknown, ids: string[]) {
      await feed.beforeRead();
      const wanted = new Set(ids);
      return feed.items.filter((i) => wanted.has(i.item_id));
    },
  } satisfies EngineFeed & {
    items: EngineItem[];
    beforePage: (page: number) => Promise<void> | void;
    beforeRead: () => Promise<void> | void;
  };
  return feed;
}

// A registered feed links every mailbox; these tests count one.
async function onlyFirstUser() {
  await prisma.user.delete({ where: { id: "engine-b" } });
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

function failPersonCreate(fails: (userId: string) => boolean) {
  const create = prisma.enginePerson.create.bind(prisma.enginePerson);
  vi.spyOn(prisma.enginePerson, "create").mockImplementation(((
    args: Parameters<typeof create>[0],
  ) => {
    if (fails(String(args.data.userId))) throw new Error("made-up failure");
    return create(args);
  }) as never);
}

async function seedMailboxes(ids: string[]) {
  await prisma.user.createMany({
    data: ids.map((id) => ({ id, email: `${id}@example.invalid` })),
  });
  await prisma.account.createMany({
    data: ids.map((id) => ({
      id: `acc-${id}`,
      userId: id,
      provider: "google",
      providerAccountId: `${id}-google`,
    })),
  });
  await prisma.emailAccount.createMany({
    data: ids.map((id) => ({
      id,
      email: `${id}@example.invalid`,
      userId: id,
      accountId: `acc-${id}`,
    })),
  });
}

async function cleanup() {
  await prisma.engineOutbox.deleteMany();
  await prisma.engineConnection.deleteMany();
  await prisma.enginePerson.deleteMany();
  await prisma.member.deleteMany({ where: { organizationId: "engine-org" } });
  await prisma.organization.deleteMany({ where: { id: "engine-org" } });
  await prisma.user.deleteMany({ where: { id: { startsWith: "engine-" } } });
}

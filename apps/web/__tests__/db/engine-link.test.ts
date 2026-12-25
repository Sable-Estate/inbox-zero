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

import prisma from "@/utils/prisma";
import { FakeEngine, makeItems } from "@/__tests__/helpers/engine-fake";
import { enqueueEngineItems } from "@/utils/engine/outbox";
import { runEngineSync } from "@/utils/engine/run";
import { searchEngine } from "@/utils/engine/search";
import {
  registerEngineFeed,
  unregisterEngineFeed,
  type EngineFeed,
} from "@/utils/engine/feed";
import type { EngineItem } from "@/utils/engine/types";

const users = ["engine-a", "engine-b"];
const HOUR = 60 * 60 * 1000;
let engine: FakeEngine;
let logged: string[];
let clock = new Date("2026-12-25T10:00:00Z");

describe.skipIf(!process.env.RUN_DB_TESTS)("Engine link", () => {
  beforeEach(async () => {
    await cleanup();
    settings.ENGINE_URL = "http://engine.invalid";
    settings.ENGINE_SERVICE_KEY = "made-up-service-key";
    settings.ENGINE_CLAIM_KEY = "made-up-claim-key-of-32-characters!!";
    engine = new FakeEngine();
    vi.stubGlobal("fetch", engine.fetch);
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
    expect(await runEngineSync(clock)).toMatchObject({ engine: "on", sent: 0 });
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

  it("one bad batch does not stop the next; the error log carries the code only", async () => {
    await queue("engine-a", makeItems(250));
    const [bad] = await prisma.engineOutbox.findMany({
      orderBy: { seq: "asc" },
    });
    engine.forced.push({
      status: 400,
      code: "invalid_ingest",
      match: (r) => r.body?.batch_id === bad.batchId,
    });
    await run();
    const rows = await prisma.engineOutbox.findMany();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      seq: bad.seq,
      parkedCode: "invalid_ingest",
    });
    expect((await link("engine-a")).items).toBe(150);
    expect(logged.some((l) => l.includes("invalid_ingest"))).toBe(true);
    expect(logged.join("\n")).not.toContain("Made-up title");
  });

  it("a reused batch id with other data is parked", async () => {
    await queue("engine-a", makeItems(3));
    await run();
    const sent = engine.ingestRequests()[0].body;
    const { connectionId, personId } = await link("engine-a");
    await prisma.engineOutbox.create({
      data: {
        personId,
        connectionId,
        kind: "batch",
        batchId: sent.batch_id,
        body: { items: makeItems(2, "other") },
        nextTryAt: clock,
      },
    });
    await run(1000);
    const [row] = await prisma.engineOutbox.findMany();
    expect(row.parkedCode).toBe("batch_reused");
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
    expect(engine.removedPeople.has(old.personId)).toBe(true);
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
      await prisma.emailAccount.findUniqueOrThrow({ where: { id: "engine-a" } })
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
    await run(2000);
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
    beforePage: (_page: number) => {},
    async listItems(_c: unknown, cursor: string | null) {
      const page = cursor ? Number(cursor) : 0;
      feed.beforePage(page);
      const slice = feed.items.slice(page * 100, page * 100 + 100);
      return {
        items: slice.map((i) => ({ itemId: i.item_id, version: i.version })),
        nextCursor:
          (page + 1) * 100 < feed.items.length ? String(page + 1) : null,
      };
    },
    async readItems(_c: unknown, ids: string[]) {
      return feed.items.filter((i) => ids.includes(i.item_id));
    },
  } satisfies EngineFeed & {
    items: EngineItem[];
    beforePage: (page: number) => void;
  };
  return feed;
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
  await prisma.member.deleteMany({ where: { organizationId: "engine-org" } });
  await prisma.organization.deleteMany({ where: { id: "engine-org" } });
  await prisma.user.deleteMany({ where: { id: { in: users } } });
}

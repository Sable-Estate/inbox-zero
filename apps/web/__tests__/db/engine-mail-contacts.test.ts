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
  sendAs: [] as string[],
  sendAsFails: false,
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
  createEmailProvider: async () => ({
    getSendAsAddresses: async () => {
      if (world.sendAsFails) throw new Error("look-up failed");
      return world.sendAs.map((email) => ({ email }));
    },
  }),
}));

import prisma from "@/utils/prisma";
import { FakeEngine } from "@/__tests__/helpers/engine-fake";
import { FakeMailbox } from "@/__tests__/helpers/gmail-fake";
import { unregisterEngineFeed } from "@/utils/engine/feed";
import { mailFeed } from "@/utils/engine/mail/mail-feed";
import { runEngineMail } from "@/utils/engine/mail/run";
import "@/utils/engine/mail/register";
import { registerEngineFeed } from "@/utils/engine/feed";
import { createRunClock } from "@/utils/engine/run-clock";
import { runEngineSync } from "@/utils/engine/run";
import { ownAddressesRow, runLane } from "@/utils/engine/outbox";
import {
  contactFieldsRefusedRecently,
  forgetAddressBookSupport,
} from "@/utils/engine/address-books/support";

const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;
const user = "engine-a";
let engine: FakeEngine;
let clock: Date;
let a: FakeMailbox;
let ticks = 0;
let logged: string[];

vi.setConfig({ testTimeout: 120_000 });

describe.skipIf(!process.env.RUN_DB_TESTS)("Engine mail: contacts", () => {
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
    world.boxes = new Map([[user, a]]);
    world.broken.clear();
    world.budgetCalls = [];
    world.pauseMs = 0;
    world.slowMs = 0;
    world.sendAs = [];
    world.sendAsFails = false;
    await seedUser(user);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    unregisterEngineFeed("gmail");
  });
  afterAll(cleanup);

  it("own addresses: at the start, after a new alias, kept after a failed look-up, nothing when unchanged", async () => {
    world.sendAs = ["Alias1@Example.invalid", "engine-a@example.invalid"];
    await step();
    const lists = () => ownLists();
    expect(lists()).toEqual([
      ["alias1@example.invalid", "engine-a@example.invalid"],
    ]);

    await step();
    await step();
    expect(lists()).toHaveLength(1);

    world.sendAs = [...world.sendAs, "alias2@example.invalid"];
    await step(HOUR);
    expect(lists()).toHaveLength(2);
    expect(lists()[1]).toEqual([
      "alias1@example.invalid",
      "alias2@example.invalid",
      "engine-a@example.invalid",
    ]);

    // The look-up fails: the longer list stands, the address alone is not sent.
    world.sendAsFails = true;
    await step(HOUR);
    await step();
    expect(lists()).toHaveLength(2);
    expect((await readerOf()).ownAddresses).toBe(JSON.stringify(lists()[1]));

    // It works again, and the alias is gone.
    world.sendAsFails = false;
    world.sendAs = ["alias1@example.invalid"];
    await step();
    expect(lists()).toHaveLength(3);
    expect(lists()[2]).toEqual([
      "alias1@example.invalid",
      "engine-a@example.invalid",
    ]);
    expect(engine.connections.get(await connectionId())?.ownAddresses).toEqual(
      lists()[2],
    );
  });

  it("own addresses: a failed look-up at the start sends nothing, a later answer sends the whole list", async () => {
    world.sendAsFails = true;
    await step();
    await step();
    expect(ownLists()).toEqual([]);
    expect((await readerOf()).bulkSince).toBeNull();
    world.sendAsFails = false;
    world.sendAs = ["alias1@example.invalid"];
    await step();
    expect(ownLists()).toEqual([
      ["alias1@example.invalid", "engine-a@example.invalid"],
    ]);
  });

  it("an engine that goes back to an older version gets the waiting batches without the new fields, loses nothing, and is asked again later", async () => {
    await step();
    expect((await readerOf()).bulkSince).not.toBeNull();
    engine.noContactFields = true;
    a.add({
      id: "news",
      headers: { "List-Unsubscribe": "<mailto:u@n.invalid>" },
    });
    a.add({ id: "plain" });
    const asked = () =>
      engine.requests.filter((r) => r.body?.own_addresses !== undefined).length;
    const before = asked();
    for (let i = 0; i < 6; i++) await step();
    expect(
      engine
        .visibleItems(await connectionId())
        .map((i) => i.item_id)
        .sort(),
    ).toEqual(["news", "plain"]);
    expect(
      engine
        .visibleItems(await connectionId())
        .some((i) => i.bulk !== undefined),
    ).toBe(false);
    expect(
      await prisma.engineOutbox.count({ where: { parkedCode: { not: null } } }),
    ).toBe(0);
    expect((await readerOf()).bulkSince).toBeNull();
    // Waiting as after a refused probe: 18 minutes, one question per five.
    expect(asked() - before).toBeLessThanOrEqual(5);

    engine.noContactFields = false;
    forgetAddressBookSupport();
    for (let i = 0; i < 5; i++) await step();
    const stored = engine.visibleItems(await connectionId());
    expect(stored.find((i) => i.item_id === "news")?.bulk).toBe(true);
    expect(stored.find((i) => i.item_id === "plain")).not.toHaveProperty(
      "bulk",
    );
    expect((await readerOf()).bulkDone).toBe(true);
  });

  it("a marked item refused for another reason does not make the engine look older: the round is left alone", async () => {
    await step();
    const since = (await readerOf()).bulkSince;
    expect(since).not.toBeNull();
    engine.forced.push({
      status: 400,
      code: "bad_item",
      match: (r) =>
        r.path === "/v1/ingest" &&
        r.body.items.some((i: { item_id: string }) => i.item_id === "odd"),
    });
    a.add({ id: "odd", headers: { "List-Id": "<l.invalid>" } });
    a.add({ id: "fine", headers: { "List-Id": "<l.invalid>" } });
    for (let i = 0; i < 6; i++) await step();
    expect((await readerOf()).bulkSince).toEqual(since);
    expect(
      engine
        .visibleItems(await connectionId())
        .map((i) => i.item_id)
        .sort(),
    ).toEqual(["fine"]);
    expect(engine.visibleItems(await connectionId())[0]?.bulk).toBe(true);
    const parked = await prisma.engineOutbox.count({
      where: { parkedCode: "bad_item" },
    });
    expect(parked).toBe(1);
  });

  it("a waiting older list is removed before a new list is sent; another 400 is logged once with its code and the same list is not asked again until it changes", async () => {
    engine.noContactFields = true;
    await step();
    const link = await prisma.engineConnection.findFirstOrThrow({
      where: { sourceRowId: user, retiredAt: null },
    });
    const person = await prisma.enginePerson.findFirstOrThrow();
    await prisma.engineOutbox.createMany({
      data: [
        ownAddressesRow(
          {
            personId: person.id,
            connectionId: link.id,
          } as Parameters<typeof ownAddressesRow>[0],
          ["old@example.invalid"],
          clock,
        ),
      ],
    });
    // The outbox is held, so the old list is still waiting when the new one goes.
    await prisma.engineConnection.update({
      where: { id: link.id },
      data: { holdUntil: new Date(clock.getTime() + 24 * HOUR) },
    });
    engine.noContactFields = false;
    engine.forced.push({
      status: 400,
      code: "bad_request",
      match: (r) =>
        r.path === "/v1/ingest" && r.body.own_addresses !== undefined,
    });
    forgetAddressBookSupport();
    await step();
    expect(logged.some((l) => l.includes("bad_request"))).toBe(true);
    const asked = () =>
      engine.requests.filter((r) => r.body?.own_addresses !== undefined).length;
    const first = asked();
    await step();
    await step();
    expect(asked()).toBe(first);
    expect(logged.filter((l) => l.includes("bad_request"))).toHaveLength(1);
    engine.forced.length = 0;
    world.sendAs = ["alias-probe@example.invalid"];
    await step();
    await prisma.engineConnection.update({
      where: { id: link.id },
      data: { holdUntil: null },
    });
    await step();
    expect(engine.connections.get(link.id)?.ownAddresses).toEqual([
      "alias-probe@example.invalid",
      "engine-a@example.invalid",
    ]);
    expect(JSON.stringify(engine.requests)).not.toContain("old@");
  });

  it("a refusal naming another property does not make the engine look older; one naming bulk does, whatever its code", async () => {
    await step();
    const since = (await readerOf()).bulkSince;
    expect(since).not.toBeNull();
    engine.forced.push({
      status: 400,
      code: "invalid_ingest",
      field: "title",
      match: (r) =>
        r.path === "/v1/ingest" &&
        r.body.items.some(
          (i: { item_id: string; bulk?: boolean }) =>
            i.item_id === "odd" && i.bulk,
        ),
    });
    a.add({ id: "odd", headers: { "List-Id": "<l.invalid>" } });
    a.add({ id: "fine", headers: { "List-Id": "<l.invalid>" } });
    for (let i = 0; i < 6; i++) await step();
    expect((await readerOf()).bulkSince).toEqual(since);
    expect(
      engine
        .visibleItems(await connectionId())
        .map((i) => i.item_id)
        .sort(),
    ).toEqual(["fine"]);
    expect(engine.visibleItems(await connectionId())[0]?.bulk).toBe(true);

    engine.forced.length = 0;
    engine.noContactFields = true;
    engine.refusalCode = "bad_request";
    engine.refusalField = "bulk";
    a.add({ id: "more", headers: { "List-Id": "<l.invalid>" } });
    for (let i = 0; i < 6; i++) await step();
    expect((await readerOf()).bulkSince).toBeNull();
    expect(
      engine
        .visibleItems(await connectionId())
        .some((i) => i.item_id === "more"),
    ).toBe(true);
  });

  it("an engine that names no property is judged by its code, and the code is logged once without content", async () => {
    engine.noContactFields = true;
    await step();
    for (let i = 0; i < 3; i++) await step(MINUTE);
    expect(
      engine.requests.filter((r) => r.body?.own_addresses !== undefined),
    ).toHaveLength(1);
    expect(logged.filter((l) => l.includes("invalid_ingest"))).toHaveLength(1);
    expect(logged.join("\n")).not.toContain("engine-a@");

    engine.refusalField = "title";
    engine.refusalCode = "invalid_ingest";
    forgetAddressBookSupport();
    await step();
    await step();
    expect(
      engine.requests.filter((r) => r.body?.own_addresses !== undefined),
    ).toHaveLength(2);
  });

  it("a refused list of own addresses stays as it was: logged once, not sent again every run, a changed list is sent", async () => {
    await step();
    expect(ownLists()).toHaveLength(1);
    engine.forced.push({
      status: 400,
      code: "bad_request",
      match: (r) =>
        r.path === "/v1/ingest" && r.body.own_addresses !== undefined,
    });
    world.sendAs = ["alias1@example.invalid"];
    await step(HOUR);
    const kept = (await readerOf()).ownAddresses;
    for (let i = 0; i < 5; i++) await step(HOUR);
    const asked = () =>
      engine.requests.filter((r) => r.body?.own_addresses !== undefined).length;
    expect(asked()).toBe(2);
    expect((await readerOf()).ownAddresses).toBe(kept);
    expect(kept).not.toBeNull();
    expect(logged.filter((l) => l.includes("bad_request"))).toHaveLength(1);

    engine.forced.length = 0;
    world.sendAs = ["alias1@example.invalid", "alias2@example.invalid"];
    await step(HOUR);
    await step();
    expect(ownLists().at(-1)).toEqual([
      "alias1@example.invalid",
      "alias2@example.invalid",
      "engine-a@example.invalid",
    ]);
  });

  it("the first list waits while the outbox lane is leased, then goes alone and the older waiting list is gone", async () => {
    engine.noContactFields = true;
    await step();
    const link = await prisma.engineConnection.findFirstOrThrow({
      where: { sourceRowId: user, retiredAt: null },
    });
    const person = await prisma.enginePerson.findFirstOrThrow();
    await prisma.engineOutbox.createMany({
      data: [
        ownAddressesRow(
          { personId: person.id, connectionId: link.id } as Parameters<
            typeof ownAddressesRow
          >[0],
          ["old@example.invalid"],
          clock,
        ),
      ],
    });
    await prisma.engineConnection.update({
      where: { id: link.id },
      data: { leaseUntil: new Date(clock.getTime() + 4 * HOUR) },
    });
    engine.noContactFields = false;
    forgetAddressBookSupport();
    const asked = () =>
      engine.requests.filter((r) => r.body?.own_addresses !== undefined).length;
    const before = asked();
    await step();
    expect(asked()).toBe(before);
    expect(
      await prisma.engineOutbox.count({ where: { connectionId: link.id } }),
    ).toBe(1);

    await prisma.engineConnection.update({
      where: { id: link.id },
      data: { leaseUntil: null },
    });
    await step();
    await step();
    expect(engine.connections.get(link.id)?.ownAddresses).toEqual([
      "engine-a@example.invalid",
    ]);
    expect(
      await prisma.engineOutbox.count({ where: { connectionId: link.id } }),
    ).toBe(0);
  });

  it("the reset for an older engine waits while a reader holds the mail, and uses the run's clock", async () => {
    await step();
    const connection = await connectionId();
    const person = await prisma.enginePerson.findFirstOrThrow();
    const later = new Date(Date.now() + 24 * HOUR);
    await prisma.engineOutbox.create({
      data: {
        personId: person.id,
        connectionId: connection,
        kind: "batch",
        body: {
          items: [
            {
              item_id: "x1",
              kind: "email",
              version: 1,
              op: "upsert",
              title: "made up",
            },
          ],
          withdrawn: ["x1"],
        },
        batchId: "made-up-batch",
        nextTryAt: later,
        createdAt: later,
      },
    });
    const since = (await readerOf()).bulkSince;
    expect(since).not.toBeNull();
    await prisma.engineMailReader.update({
      where: { connectionId: connection },
      data: { leaseUntil: new Date(later.getTime() + HOUR) },
    });
    await runLane(
      connection,
      createRunClock(later, () => 0),
    );
    expect((await readerOf()).bulkSince).toEqual(since);
    expect(
      await prisma.engineOutbox.count({ where: { connectionId: connection } }),
    ).toBe(1);

    await prisma.engineMailReader.update({
      where: { connectionId: connection },
      data: { leaseUntil: null },
    });
    await prisma.engineOutbox.updateMany({ data: { nextTryAt: later } });
    await runLane(
      connection,
      createRunClock(later, () => 0),
    );
    expect((await readerOf()).bulkSince).toBeNull();
    expect((await readerOf()).leaseUntil).toBeNull();
    expect(
      await prisma.engineOutbox.count({ where: { connectionId: connection } }),
    ).toBe(0);
    expect(
      contactFieldsRefusedRecently(person.id, later.getTime() + MINUTE),
    ).toBe(true);
  });

  it("an older engine refuses the first list once and gets no bulk mark; the round starts once it knows the fields", async () => {
    engine.noContactFields = true;
    a.add({
      id: "news",
      headers: { "List-Unsubscribe": "<mailto:u@n.invalid>" },
    });
    a.add({ id: "plain" });
    for (let i = 0; i < 3; i++) await step();
    expect(JSON.stringify(engine.requests)).not.toContain('"bulk"');
    // A refused question is not asked again for five minutes: two in nine.
    expect(
      engine.requests.filter((r) => r.body?.own_addresses !== undefined),
    ).toHaveLength(2);
    expect((await readerOf()).bulkSince).toBeNull();
    expect(engine.visibleItems(await connectionId())).toHaveLength(2);

    engine.noContactFields = false;
    forgetAddressBookSupport();
    for (let i = 0; i < 4; i++) await step();
    const stored = engine.visibleItems(await connectionId());
    expect(stored.find((i) => i.item_id === "news")?.bulk).toBe(true);
    expect(stored.find((i) => i.item_id === "plain")).not.toHaveProperty(
      "bulk",
    );
    expect(engine.connections.get(await connectionId())?.ownAddresses).toEqual([
      "engine-a@example.invalid",
    ]);
    expect((await readerOf()).bulkDone).toBe(true);
  });

  it("an engine with address books but without the contact fields keeps indexing marked mail", async () => {
    engine.noContactFields = true;
    for (let i = 0; i < 5; i++)
      a.add({ id: `n${i}`, headers: { "List-Id": "<l.invalid>" } });
    for (let i = 0; i < 3; i++) await step();
    expect(engine.visibleItems(await connectionId())).toHaveLength(5);
    expect(
      await prisma.engineOutbox.count({ where: { parkedCode: { not: null } } }),
    ).toBe(0);
  });

  it.each([
    ["without a stop", 1_000_000],
    ["stopped after each step", 25],
  ])("250 stored mails, %s: only the marked ones are sent again, once", async (_name, budget) => {
    engine.noContactFields = true;
    fill(a, 250);
    await settle(1_000_000);
    const connection = await connectionId();
    const before = sentItems();
    expect(before).toBeGreaterThanOrEqual(250);
    expect(JSON.stringify(engine.requests)).not.toContain('"bulk"');
    const reads = (id: string) =>
      a.calls.filter((c) => c.name === "get" && c.params.id === id).length;
    expect(reads("m001")).toBe(1);

    engine.noContactFields = false;
    forgetAddressBookSupport();
    await settle(budget);
    const marked = (i: number) => i % 5 === 0;
    const stored = engine.visibleItems(connection);
    expect(
      stored
        .filter((i) => i.bulk === true)
        .map((i) => i.item_id)
        .sort(),
    ).toEqual(
      a
        .kept()
        .map((m) => m.id)
        .filter((_, i) => marked(i + 1))
        .sort(),
    );
    expect(sentItems() - before).toBe(50);
    expect((await readerOf()).bulkDone).toBe(true);
    // Each mail was read once more; unmarked mail is not read again after it.
    expect(reads("m001")).toBe(2);
    expect(reads("m005")).toBe(2);

    const sentAfter = sentItems();
    const getsAfter = a.count("get");
    await settle(budget);
    await settle(budget);
    expect(sentItems()).toBe(sentAfter);
    expect(a.count("get")).toBe(getsAfter);
  });

  it("a batch the engine finds too big (413) is sent in halves, never the same body for ever", async () => {
    fill(a, 30);
    engine.forced.push({
      status: 413,
      code: "body_too_large",
      match: (r) => r.path === "/v1/ingest" && r.body.items.length > 3,
    });
    await settle(1_000_000);
    expect(
      engine
        .visibleItems(await connectionId())
        .map((i) => i.item_id)
        .sort(),
    ).toEqual(
      a
        .kept()
        .map((m) => m.id)
        .sort(),
    );
  });
});

async function step(afterMs = 3 * MINUTE, budget = 200_000) {
  clock = new Date(clock.getTime() + afterMs);
  await runEngineSync(
    clock,
    createRunClock(clock, () => 0),
  );
  ticks = 0;
  await runEngineMail(
    clock,
    createRunClock(clock, budget >= 200_000 ? () => 0 : () => ticks++, budget),
  );
  await runEngineSync(
    clock,
    createRunClock(clock, () => 0),
  );
}

// Runs until nothing is left to read or send.
async function settle(budget: number) {
  for (let i = 0; i < 400; i++) {
    await step(MINUTE, budget);
    const reader = await prisma.engineMailReader.findFirst();
    const waiting = await prisma.engineMailItem.count({
      where: { OR: [{ due: { gt: 0 } }, { version: null }] },
    });
    const outbox = await prisma.engineOutbox.count({
      where: { parkedCode: null },
    });
    if (reader?.catchupDone && waiting === 0 && outbox === 0 && i > 3) return;
  }
  throw new Error("did not settle");
}

function ownLists() {
  return engine
    .ingestRequests()
    .filter((r) => r.body.own_addresses)
    .map((r) => r.body.own_addresses as string[]);
}

function sentItems() {
  return engine.ingestRequests().reduce((n, r) => n + r.body.items.length, 0);
}

function fill(box: FakeMailbox, count: number) {
  for (let i = 1; i <= count; i++) {
    box.add({
      id: `m${String(i).padStart(3, "0")}`,
      internalDate: Date.parse("2026-12-20T10:00:00Z") - i * MINUTE,
      headers:
        i % 5 === 0
          ? { "List-Unsubscribe": "<mailto:u@n.invalid>" }
          : undefined,
    });
  }
}

async function connectionId() {
  const c = await prisma.engineConnection.findFirstOrThrow({
    where: { sourceRowId: user, retiredAt: null },
  });
  return c.id;
}

async function readerOf() {
  return await prisma.engineMailReader.findUniqueOrThrow({
    where: { connectionId: await connectionId() },
  });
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

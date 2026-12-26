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
  clients: new Map<string, any>(),
  broken: new Set<string>(),
}));
vi.mock("@/utils/calendar/client", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("@/utils/calendar/client")>();
  return {
    ...actual,
    getCalendarClientWithRefresh: async ({
      connectionId,
    }: {
      connectionId: string;
    }) => {
      const account = world.clients.get(connectionId);
      if (!account || world.broken.has(connectionId))
        throw new Error("token failure");
      return account.google;
    },
  };
});
vi.mock("@/utils/outlook/calendar-client", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("@/utils/outlook/calendar-client")>();
  return {
    ...actual,
    getCalendarClientWithRefresh: async ({
      connectionId,
    }: {
      connectionId: string;
    }) => {
      const account = world.clients.get(connectionId);
      if (!account || world.broken.has(connectionId))
        throw new Error("token failure");
      return account.microsoft;
    },
  };
});

import { createHash } from "node:crypto";
import prisma from "@/utils/prisma";
import { FakeEngine } from "@/__tests__/helpers/engine-fake";
import {
  FakeCalendarAccount,
  type FakeEvent,
} from "@/__tests__/helpers/calendar-fake";
import { registerEngineFeed, unregisterEngineFeed } from "@/utils/engine/feed";
import { ensureEngineConnection } from "@/utils/engine/identity";
import { calendarFeed } from "@/utils/engine/calendar/calendar-feed";
import { runEngineCalendar } from "@/utils/engine/calendar/run";
import { createRunClock } from "@/utils/engine/run-clock";
import { runEngineSync } from "@/utils/engine/run";
import { searchEngine } from "@/utils/engine/search";

const MINUTE = 60 * 1000;
const DAY = 24 * 60 * MINUTE;
let engine: FakeEngine;
let logged: string[];
let clock = new Date("2026-12-25T10:00:00Z");

class Crash extends Error {}

vi.setConfig({ testTimeout: 120_000 });

describe.skipIf(!process.env.RUN_DB_TESTS)("Engine calendar reader", () => {
  beforeEach(async () => {
    await cleanup();
    settings.ENGINE_URL = "http://engine.invalid";
    settings.ENGINE_SERVICE_KEY = "made-up-service-key";
    settings.ENGINE_CLAIM_KEY = "made-up-claim-key-of-32-characters!!";
    engine = new FakeEngine();
    vi.stubGlobal("fetch", (url: string, init: RequestInit) => {
      if (new URL(String(url)).pathname === "/v1/search")
        return calendarSearch(engine, init);
      return engine.fetch(url, init);
    });
    logged = [];
    for (const level of ["log", "error", "warn", "info"] as const) {
      vi.spyOn(console, level).mockImplementation((...args) => {
        logged.push(args.join(" "));
      });
    }
    clock = new Date("2026-12-25T10:00:00Z");
    world.clients = new Map();
    world.broken.clear();
    registerEngineFeed("calendar", calendarFeed);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    unregisterEngineFeed("calendar");
  });
  afterAll(cleanup);

  it("600 events in three calendars survive a stop, a replay and changes: the engine holds exactly the window", async () => {
    const { account, connectionId } = await seed("engine-cal-a", "google", [
      "cal-1",
      "cal-2",
      "cal-3",
    ]);
    for (let i = 0; i < 600; i++) {
      account.add({
        id: `e${String(i).padStart(3, "0")}`,
        calendarId: `cal-${(i % 3) + 1}`,
        start: "2026-12-20T10:00:00Z",
        end: "2026-12-20T11:00:00Z",
      });
    }
    // Stop after the first page of the second calendar was saved.
    account.beforeCall = (name, count) => {
      if (name === "events.list" && count === 2) throw new Crash();
    };
    await step();
    account.beforeCall = null;
    await step();
    expect(await held("engine-cal-a")).toHaveLength(600);

    // A replay (the daily list empties the marks) sends nothing new.
    const before = engine.ingestRequests().length;
    await prisma.engineMailItem.updateMany({
      where: { connectionId },
      data: { mark: null },
    });
    await step();
    expect(await held("engine-cal-a")).toHaveLength(600);
    expect(engine.ingestRequests().length).toBeGreaterThan(before);

    // New, changed, moved, cancelled and deleted.
    account.add({ id: "new-1", calendarId: "cal-1" });
    const changed = account.events.find((e) => e.id === "e000")!;
    changed.title = "Changed meeting";
    const moved = account.events.find((e) => e.id === "e001")!;
    moved.start = "2026-12-21T10:00:00Z";
    moved.end = "2026-12-21T11:00:00Z";
    account.events.find((e) => e.id === "e002")!.cancelled = true;
    account.remove("e003");
    await step();
    const heldIds = await held("engine-cal-a");
    expect(heldIds).toHaveLength(600 - 2 + 1); // cancelled + deleted gone, new added
    expect(heldIds).toContain(itemId(account, "new-1"));
    expect(heldIds).not.toContain(itemId(account, "e002"));
    expect(heldIds).not.toContain(itemId(account, "e003"));
  });

  it("two people in one meeting: each finds only their own item, by title, person, place, date and thread", async () => {
    const a = await seed("engine-cal-a", "google", ["cal-a"]);
    const b = await seed("engine-cal-b", "microsoft", ["cal-b"]);
    const meeting = {
      iCalUID: "shared-meeting@example.invalid",
      title: "Quarterly planning",
      place: "Boardroom",
      start: "2026-12-20T10:00:00Z",
      end: "2026-12-20T11:00:00Z",
      organizer: { address: "boss@example.invalid", name: "Boss" },
      attendees: [{ address: "me@example.invalid", name: "Me" }],
      recurringEventId: "series-1",
    };
    a.account.add({ id: "a-1", calendarId: "cal-a", ...meeting });
    b.account.add({
      id: "b-1",
      calendarId: "cal-b",
      ...meeting,
      seriesMasterId: "series-1",
      recurringEventId: undefined,
    });
    await step();

    for (const user of ["engine-cal-a", "engine-cal-b"]) {
      expect(
        (await searchEngine(user, { query: "quarterly" })).items,
      ).toHaveLength(1);
      expect(
        (
          await searchEngine(user, {
            filters: { people: ["boss@example.invalid"] },
          })
        ).items,
      ).toHaveLength(1);
      expect(
        (await searchEngine(user, { query: "boardroom" })).items,
      ).toHaveLength(1);
      expect(
        (
          await searchEngine(user, {
            filters: {
              dates: {
                from: "2026-12-20T00:00:00Z",
                to: "2026-12-20T23:59:59Z",
              },
            },
          })
        ).items,
      ).toHaveLength(1);
      expect(
        (await searchEngine(user, { filters: { thread: "series-1" } as any }))
          .items,
      ).toHaveLength(1);
      expect(
        (await searchEngine(user, { query: "quarterly" })).items[0].title,
      ).toBe("Quarterly planning");
    }
    // Each person's item is their own connection's, never the other's.
    const aItem = (await searchEngine("engine-cal-a", { query: "quarterly" }))
      .items[0];
    const bItem = (await searchEngine("engine-cal-b", { query: "quarterly" }))
      .items[0];
    expect(aItem.connection_id).not.toBe(bItem.connection_id);
  });

  it("words planted in description, body and join link are never asked for, stored, sent or logged", async () => {
    const { account } = await seed("engine-cal-a", "google", ["cal-1"]);
    account.add({
      id: "secret",
      calendarId: "cal-1",
      title: "Plain meeting",
      description: "DESCRIPTIONWORD",
      body: "BODYWORD",
      joinLink: "https://meet.example.invalid/JOINWORD",
    });
    const ms = await seed("engine-cal-b", "microsoft", ["cal-b"]);
    ms.account.add({
      id: "secret-ms",
      calendarId: "cal-b",
      title: "Plain meeting",
      description: "DESCRIPTIONWORD",
      body: "BODYWORD",
      joinLink: "https://meet.example.invalid/JOINWORD",
    });
    await step();
    // The fake refuses any forbidden field, so a completed pass asked for none.
    const text = JSON.stringify(engine.ingestRequests());
    for (const word of ["DESCRIPTIONWORD", "BODYWORD", "JOINWORD"]) {
      expect(text).not.toContain(word);
      expect(logged.join("\n")).not.toContain(word);
    }
    const rows = await prisma.engineMailItem.findMany();
    expect(
      JSON.stringify(rows, (_k, v) => (typeof v === "bigint" ? Number(v) : v)),
    ).not.toContain("DESCRIPTIONWORD");
  });

  it("no title, name, address or place in a log line", async () => {
    const { account } = await seed("engine-cal-a", "google", ["cal-1"]);
    account.add({
      id: "pii",
      calendarId: "cal-1",
      title: "Secret Title",
      place: "Secret Place",
      organizer: { address: "boss@example.invalid", name: "Secret Name" },
    });
    account.beforeCall = (name, count) => {
      if (name === "events.list" && count === 1) throw new Crash();
    };
    await step();
    const text = logged.join("\n");
    for (const word of [
      "Secret Title",
      "Secret Place",
      "Secret Name",
      "boss@example.invalid",
    ]) {
      expect(text).not.toContain(word);
    }
  });

  it("weekly meeting: one moved, one cancelled, then the series ends", async () => {
    const { account, connectionId } = await seed("engine-cal-a", "google", [
      "cal-1",
    ]);
    const series = "weekly-series";
    const base = Date.parse("2026-12-20T10:00:00Z");
    for (let w = 0; w < 4; w++) {
      const start = new Date(base + w * 7 * DAY).toISOString();
      const end = new Date(base + w * 7 * DAY + HOUR()).toISOString();
      account.add({
        id: `wk-${w}`,
        calendarId: "cal-1",
        iCalUID: "weekly@example.invalid",
        recurringEventId: series,
        originalStartTime: start,
        start,
        end,
        title: "Weekly sync",
      });
    }
    await step();
    expect(await held("engine-cal-a")).toHaveLength(4);
    const ids = await held("engine-cal-a");

    // Move week 1: its item id stays (originalStartTime unchanged).
    const wk1 = account.events.find((e) => e.id === "wk-1")!;
    wk1.start = new Date(base + 8 * DAY).toISOString();
    wk1.end = new Date(base + 8 * DAY + HOUR()).toISOString();
    await step();
    expect(await held("engine-cal-a")).toEqual(ids);

    // Cancel week 2.
    account.events.find((e) => e.id === "wk-2")!.cancelled = true;
    await step();
    expect(await held("engine-cal-a")).toHaveLength(3);

    // The series ends: every instance goes.
    for (const e of [...account.events]) account.remove(e.id);
    await step();
    expect(await held("engine-cal-a")).toHaveLength(0);
    expect(await prisma.engineMailItem.count({ where: { connectionId } })).toBe(
      0,
    );
  });

  it("the window moves a day", async () => {
    const { account } = await seed("engine-cal-a", "google", ["cal-1"]);
    // An event still inside the window's lower edge, which a day's move drops.
    account.add({
      id: "edge",
      calendarId: "cal-1",
      start: "2025-12-25T10:00:00Z",
      end: "2025-12-25T12:00:00Z",
    });
    account.add({ id: "inside", calendarId: "cal-1" });
    await step();
    expect(await held("engine-cal-a")).toHaveLength(2);
    clock = new Date(clock.getTime() + DAY);
    await step(0);
    const heldIds = await held("engine-cal-a");
    expect(heldIds).toHaveLength(1);
    expect(heldIds).toContain(itemId(account, "inside"));
  });

  it("one meeting in two calendars is one item, and stays when one is switched off", async () => {
    const { account, connectionId } = await seed("engine-cal-a", "google", [
      "cal-1",
      "cal-2",
    ]);
    const shared = {
      iCalUID: "shared@example.invalid",
      title: "Shared meeting",
      start: "2026-12-20T10:00:00Z",
      end: "2026-12-20T11:00:00Z",
    };
    account.add({ id: "s-1", calendarId: "cal-1", ...shared });
    account.add({ id: "s-2", calendarId: "cal-2", ...shared });
    await step();
    expect(await held("engine-cal-a")).toHaveLength(1);

    await prisma.calendar.updateMany({
      where: {
        connectionId: await calendarConnectionId("engine-cal-a"),
        calendarId: "cal-2",
      },
      data: { isEnabled: false },
    });
    await step();
    expect(await held("engine-cal-a")).toHaveLength(1);
    expect(connectionId).toBeTruthy();
  });

  it("a failing second page deletes nothing", async () => {
    const { account, connectionId } = await seed("engine-cal-a", "google", [
      "cal-1",
    ]);
    for (let i = 0; i < 600; i++)
      account.add({ id: `e${i}`, calendarId: "cal-1" });
    await step();
    expect(await held("engine-cal-a")).toHaveLength(600);

    account.remove("e0");
    const callsBefore = account.count("events.list");
    account.beforeCall = (name, count) => {
      if (name === "events.list" && count === callsBefore + 2)
        throw new Crash();
    };
    await step();
    account.beforeCall = null;
    // The failing pass deleted nothing.
    expect(await prisma.engineMailItem.count({ where: { connectionId } })).toBe(
      600,
    );
    await step();
    expect(await held("engine-cal-a")).toHaveLength(599);
  });

  it("a calendar that is gone loses its events, the others keep theirs", async () => {
    const { account } = await seed("engine-cal-a", "google", [
      "cal-1",
      "cal-2",
    ]);
    account.add({ id: "keep", calendarId: "cal-1" });
    account.add({ id: "lose", calendarId: "cal-2" });
    await step();
    expect(await held("engine-cal-a")).toHaveLength(2);
    account.calendars.find((c) => c.calendarId === "cal-2")!.gone = true;
    await step();
    const heldIds = await held("engine-cal-a");
    expect(heldIds).toHaveLength(1);
    expect(heldIds).toContain(itemId(account, "keep"));
  });

  it("nothing changed: nothing sent", async () => {
    const { account } = await seed("engine-cal-a", "google", ["cal-1"]);
    account.add({ id: "e1", calendarId: "cal-1" });
    await step();
    const before = engine.ingestRequests().length;
    await step();
    expect(engine.ingestRequests().length).toBe(before);
  });

  it("20 waiting batches stop the pass", async () => {
    const { account, connectionId } = await seed("engine-cal-a", "google", [
      "cal-1",
    ]);
    account.add({ id: "e1", calendarId: "cal-1" });
    await step();
    const link = await prisma.engineConnection.findFirstOrThrow({
      where: { sourceRowId: await calendarConnectionId("engine-cal-a") },
    });
    for (let i = 0; i < 20; i++) {
      await prisma.engineOutbox.create({
        data: {
          personId: link.personId,
          connectionId: link.id,
          kind: "batch",
          body: { items: [] },
          batchId: `waiting-${i}`,
          nextTryAt: new Date(clock.getTime() + HOUR()),
        },
      });
    }
    account.add({ id: "e2", calendarId: "cal-1" });
    clock = new Date(clock.getTime() + 11 * MINUTE);
    const callsBefore = account.count("events.list");
    await runEngineCalendar(
      clock,
      createRunClock(clock, () => 0, 200_000),
    );
    expect(account.count("events.list")).toBe(callsBefore);
    const reader = await prisma.engineMailReader.findUniqueOrThrow({
      where: { connectionId },
    });
    expect(reader.nextReadAt.getTime()).toBeLessThanOrEqual(
      clock.getTime() + MINUTE,
    );
  });

  it("429 isn't a failure", async () => {
    const { account, connectionId } = await seed("engine-cal-a", "google", [
      "cal-1",
    ]);
    account.add({ id: "e1", calendarId: "cal-1" });
    account.rateLimitSeconds = 120;
    await step();
    const reader = await prisma.engineMailReader.findUniqueOrThrow({
      where: { connectionId },
    });
    expect(reader.tries).toBe(0);
    expect(reader.nextReadAt.getTime()).toBeGreaterThanOrEqual(
      clock.getTime() + 120_000,
    );
    await step(3 * MINUTE);
    expect(await held("engine-cal-a")).toHaveLength(1);
  });

  it("an unlinked account takes its events out of the index; linking again re-reads them", async () => {
    const { account, connectionId } = await seed("engine-cal-a", "google", [
      "cal-1",
    ]);
    account.add({ id: "e1", calendarId: "cal-1" });
    await step();
    expect(await held("engine-cal-a")).toHaveLength(1);
    const calConnId = await calendarConnectionId("engine-cal-a");

    await prisma.calendarConnection.update({
      where: { id: calConnId },
      data: { isConnected: false },
    });
    await step();
    // The events leave the index and the stored rows go with them.
    expect(await held("engine-cal-a")).toHaveLength(0);
    expect(await prisma.engineMailItem.count({ where: { connectionId } })).toBe(
      0,
    );
    const conn = await prisma.engineConnection.findFirstOrThrow({
      where: { sourceRowId: calConnId },
    });
    expect(conn.signedOut).toBe(true);

    await prisma.calendarConnection.update({
      where: { id: calConnId },
      data: { isConnected: true },
    });
    account.add({ id: "e2", calendarId: "cal-1" });
    await step();
    expect(await held("engine-cal-a")).toHaveLength(2);

    await prisma.calendarConnection.delete({ where: { id: calConnId } });
    await step();
    expect(await held("engine-cal-a")).toHaveLength(0);
  });

  it("all-day event and daylight saving change", async () => {
    const { account } = await seed("engine-cal-a", "google", ["cal-1"]);
    account.add({
      id: "allday",
      calendarId: "cal-1",
      allDay: true,
      start: "2026-12-25",
      end: "2026-12-26",
    });
    account.add({
      id: "dst",
      calendarId: "cal-1",
      start: "2026-03-08T10:00:00Z",
      end: "2026-03-08T11:00:00Z",
    });
    await step();
    const items = (await searchEngine("engine-cal-a", { limit: 100 })).items;
    const allday = items.find((i) => i.title === "Meeting allday")!;
    expect(allday.dates).toEqual({
      start_at: "2026-12-25T00:00:00.000Z",
      end_at: "2026-12-26T00:00:00.000Z",
    });
    const dst = items.find((i) => i.title === "Meeting dst")!;
    expect(dst.dates?.start_at).toBe("2026-03-08T10:00:00.000Z");
  });

  it("an item missing in the engine is sent again", async () => {
    const { account, connectionId } = await seed("engine-cal-a", "google", [
      "cal-1",
    ]);
    account.add({ id: "e1", calendarId: "cal-1" });
    await step();
    const id = itemId(account, "e1");
    // The engine loses the item; the daily list reports it missing.
    const conn = engine.connections.get(connectionId)!;
    conn.items.delete(id);
    await prisma.engineConnection.update({
      where: { id: connectionId },
      data: { nextFullListAt: clock },
    });
    await step();
    expect(await held("engine-cal-a")).toContain(id);
  });

  it("two runs at once read once", async () => {
    const { account } = await seed("engine-cal-a", "google", ["cal-1"]);
    for (let i = 0; i < 30; i++)
      account.add({ id: `e${i}`, calendarId: "cal-1" });
    await runEngineSync(
      clock,
      createRunClock(clock, () => 0),
    );
    await Promise.all([
      runEngineCalendar(
        clock,
        createRunClock(clock, () => 0, 200_000),
      ),
      runEngineCalendar(
        clock,
        createRunClock(clock, () => 0, 200_000),
      ),
    ]);
    expect(account.count("events.list")).toBe(1);
  });

  it("a broken account holds up no other", async () => {
    const a = await seed("engine-cal-a", "google", ["cal-a"]);
    const b = await seed("engine-cal-b", "google", ["cal-b"]);
    a.account.add({ id: "a-1", calendarId: "cal-a" });
    b.account.add({ id: "b-1", calendarId: "cal-b" });
    world.broken.add(await calendarConnectionId("engine-cal-a"));
    await step();
    expect(await held("engine-cal-b")).toHaveLength(1);
    expect(await held("engine-cal-a")).toHaveLength(0);
  });

  it("engine off: no query", async () => {
    settings.ENGINE_CLAIM_KEY = undefined;
    const raw = vi.spyOn(prisma, "$queryRaw");
    const find = vi.spyOn(prisma.engineConnection, "findMany");
    expect(await runEngineCalendar(clock)).toEqual({ engine: "off" });
    expect(raw).not.toHaveBeenCalled();
    expect(find).not.toHaveBeenCalled();
  });

  it("the whole Google calendar list is read: 130 calendars across pages", async () => {
    const ids = Array.from({ length: 130 }, (_, i) => `cal-${i}`);
    const { account } = await seed("engine-cal-a", "google", ids);
    // Events only beyond the first page: a truncated list would treat these
    // calendars as removed and never read them.
    account.add({ id: "e-100", calendarId: "cal-100" });
    account.add({ id: "e-129", calendarId: "cal-129" });
    await step();
    const heldIds = await held("engine-cal-a");
    expect(heldIds).toHaveLength(2);
    expect(heldIds).toContain(itemId(account, "e-100"));
    expect(heldIds).toContain(itemId(account, "e-129"));
  });

  it("the whole Microsoft calendar list is read: 25 calendars across pages", async () => {
    const ids = Array.from({ length: 25 }, (_, i) => `cal-${i}`);
    const { account } = await seed("engine-cal-a", "microsoft", ids);
    account.add({ id: "e-10", calendarId: "cal-10" });
    account.add({ id: "e-24", calendarId: "cal-24" });
    await step();
    const heldIds = await held("engine-cal-a");
    expect(heldIds).toHaveLength(2);
    expect(heldIds).toContain(itemId(account, "e-10"));
    expect(heldIds).toContain(itemId(account, "e-24"));
  });

  it("a failing second calendar-list page deletes nothing", async () => {
    const ids = Array.from({ length: 130 }, (_, i) => `cal-${i}`);
    const { account, connectionId } = await seed("engine-cal-a", "google", ids);
    account.add({ id: "e-100", calendarId: "cal-100" });
    account.add({ id: "e-129", calendarId: "cal-129" });
    await step();
    expect(await held("engine-cal-a")).toHaveLength(2);

    // The daily list refresh fails on its second page: the list is unknown, so
    // no calendar counts as removed and nothing is deleted.
    account.beforeCall = (name, count) => {
      if (name === "calendarList.list" && count === 2) throw new Crash();
    };
    clock = new Date(clock.getTime() + DAY);
    await step(0);
    account.beforeCall = null;
    expect(await prisma.engineMailItem.count({ where: { connectionId } })).toBe(
      2,
    );
    expect(await held("engine-cal-a")).toHaveLength(2);
  });

  it("600 events in a UTC-8 mailbox keep their true instants on every page, across a clock change", async () => {
    const { account, connectionId } = await seed("engine-cal-a", "microsoft", [
      "cal-1",
    ]);
    account.microsoftTimeZone = "America/Los_Angeles";
    const base = Date.parse("2026-03-07T00:00:00Z");
    const expected = new Map<string, string>();
    for (let i = 0; i < 600; i++) {
      const start = new Date(base + i * 30 * MINUTE);
      const end = new Date(start.getTime() + HOUR());
      account.add({
        id: `e${i}`,
        calendarId: "cal-1",
        start: start.toISOString(),
        end: end.toISOString(),
      });
      expected.set(itemId(account, `e${i}`), start.toISOString());
    }
    await step();

    // Every calendarView page asked for UTC, not just the first.
    const viewCalls = account.calls.filter(
      (c) =>
        c.name === "graph.get" &&
        String(c.params.path).includes("calendarView"),
    );
    expect(viewCalls.length).toBeGreaterThan(1);
    for (const c of viewCalls)
      expect(c.params.headers.Prefer).toContain('outlook.timezone="UTC"');

    const items = (await searchEngine("engine-cal-a", { limit: 5000 })).items;
    expect(items).toHaveLength(600);
    for (const it of items)
      expect(it.dates?.start_at).toBe(expected.get(it.item_id));

    // Even when the answer names the mailbox zone instead of UTC, the instants
    // are converted, never taken as UTC.
    account.honorPreferUtc = false;
    await prisma.engineMailItem.updateMany({
      where: { connectionId },
      data: { mark: null },
    });
    await step();
    const again = (await searchEngine("engine-cal-a", { limit: 5000 })).items;
    expect(again).toHaveLength(600);
    for (const it of again)
      expect(it.dates?.start_at).toBe(expected.get(it.item_id));
  });

  it("one calendar with a lasting error is skipped, its events kept, the others go on", async () => {
    const { account, connectionId } = await seed("engine-cal-a", "google", [
      "cal-1",
      "cal-2",
      "cal-3",
    ]);
    account.add({ id: "keep-1", calendarId: "cal-1" });
    account.add({ id: "bad-1", calendarId: "cal-2" });
    account.add({ id: "keep-3", calendarId: "cal-3" });
    await step();
    expect(await held("engine-cal-a")).toHaveLength(3);

    // cal-2 answers 403 from now on; cal-3 sorts after it.
    account.calendars.find((c) => c.calendarId === "cal-2")!.forbidden = true;
    account.add({ id: "new-1", calendarId: "cal-1" });
    account.add({ id: "new-3", calendarId: "cal-3" });
    account.remove("keep-3");
    await step();

    const heldIds = await held("engine-cal-a");
    // The bad calendar's stored event stays, and the calendars after it go on.
    expect(heldIds).toContain(itemId(account, "bad-1"));
    expect(heldIds).toContain(itemId(account, "new-1"));
    expect(heldIds).toContain(itemId(account, "new-3"));
    // A partial pass deletes nothing: the removed event waits for a full list.
    expect(heldIds).toContain(itemId(account, "keep-3"));
    expect(await prisma.engineMailItem.count({ where: { connectionId } })).toBe(
      5,
    );
    // The pass completed, so the bad calendar is tried again on the next pass.
    const reader = await prisma.engineMailReader.findUniqueOrThrow({
      where: { connectionId },
    });
    expect(reader.tries).toBe(0);

    account.calendars.find((c) => c.calendarId === "cal-2")!.forbidden = false;
    await step();
    const after = await held("engine-cal-a");
    expect(after).toContain(itemId(account, "bad-1"));
    expect(after).not.toContain(itemId(account, "keep-3"));
  });

  it("a hidden or free/busy Google calendar is not read; one switched on by hand stays read", async () => {
    const { account } = await seed("engine-cal-a", "google", ["cal-visible"]);
    account.addCalendar({
      calendarId: "cal-hidden",
      name: "cal-hidden",
      hidden: true,
    });
    account.addCalendar({
      calendarId: "cal-freebusy",
      name: "cal-freebusy",
      accessRole: "freeBusyReader",
    });
    account.add({ id: "v", calendarId: "cal-visible" });
    account.add({ id: "h", calendarId: "cal-hidden" });
    account.add({ id: "f", calendarId: "cal-freebusy" });
    await step();

    const heldIds = await held("engine-cal-a");
    expect(heldIds).toContain(itemId(account, "v"));
    expect(heldIds).not.toContain(itemId(account, "h"));
    expect(heldIds).not.toContain(itemId(account, "f"));

    // Switching the hidden one on by hand in settings reads it.
    const calConnId = await calendarConnectionId("engine-cal-a");
    await prisma.calendar.updateMany({
      where: { connectionId: calConnId, calendarId: "cal-hidden" },
      data: { isEnabled: true },
    });
    await step();
    expect(await held("engine-cal-a")).toContain(itemId(account, "h"));
  });
});

function HOUR() {
  return 60 * MINUTE;
}

async function step(afterMs = 11 * MINUTE) {
  clock = new Date(clock.getTime() + afterMs);
  await runEngineSync(
    clock,
    createRunClock(clock, () => 0),
  );
  await runEngineCalendar(
    clock,
    createRunClock(clock, () => 0, 200_000),
  );
  await runEngineSync(
    clock,
    createRunClock(clock, () => 0),
  );
}

async function seed(
  user: string,
  provider: "google" | "microsoft",
  calendarIds: string[],
) {
  await prisma.user.create({
    data: { id: user, email: `${user}@example.invalid` },
  });
  const account = await prisma.account.create({
    data: { userId: user, provider, providerAccountId: `${user}-${provider}` },
  });
  await prisma.emailAccount.create({
    data: {
      id: user,
      email: `${user}@example.invalid`,
      userId: user,
      accountId: account.id,
    },
  });
  const connection = await prisma.calendarConnection.create({
    data: {
      provider,
      email: `${user}@example.invalid`,
      emailAccountId: user,
      accessToken: "access-token",
      refreshToken: "refresh-token",
      expiresAt: new Date(clock.getTime() + HOUR()),
    },
  });
  for (const [i, calendarId] of calendarIds.entries()) {
    await prisma.calendar.create({
      data: {
        connectionId: connection.id,
        calendarId,
        name: calendarId,
        primary: i === 0,
      },
    });
  }
  const fake = new FakeCalendarAccount(provider);
  for (const [i, calendarId] of calendarIds.entries())
    fake.addCalendar({ calendarId, name: calendarId, primary: i === 0 });
  world.clients.set(connection.id, fake);
  const link = await ensureEngineConnection({
    source: "calendar",
    sourceRowId: connection.id,
    now: clock,
  });
  return { account: fake, connectionId: link!.connectionId };
}

async function calendarConnectionId(user: string) {
  const connection = await prisma.calendarConnection.findFirstOrThrow({
    where: { emailAccountId: user },
  });
  return connection.id;
}

function itemId(account: FakeCalendarAccount, id: string) {
  const event = account.events.find((e) => e.id === id);
  if (!event) {
    // Removed events keep their id in the engine until deleted; recompute.
    return sha(`uid-${id}@example.invalid`);
  }
  return account.provider === "google"
    ? googleId(event)
    : event.iCalUID
      ? sha(event.iCalUID)
      : event.id;
}

function googleId(event: FakeEvent) {
  if (event.recurringEventId && event.originalStartTime)
    return sha(`${event.iCalUID}@${event.originalStartTime}`);
  return event.iCalUID ? sha(event.iCalUID) : event.id;
}

function sha(value: string) {
  return createHash("sha256").update(value).digest("hex");
}

async function held(user: string) {
  const result = await searchEngine(user, { limit: 5000 });
  return result.items.map((i) => i.item_id).sort();
}

// A contract-faithful search over the fake engine: words match title or labels,
// with the kinds/people/tags/subject/dates/source/thread filters.
function calendarSearch(fake: FakeEngine, init: RequestInit): Response {
  const headers = init.headers as Record<string, string>;
  const claim = decodeClaim(headers["x-user-claim"]);
  const body = JSON.parse(String(init.body));
  const words = String(body.query ?? "")
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean);
  const filters = body.filters ?? {};
  const items: any[] = [];
  for (const [id, c] of fake.connections) {
    if (c.personId !== claim?.sub || c.hidden) continue;
    if (filters.source && !filters.source.includes(c.source)) continue;
    for (const item of c.items.values()) {
      if (item.op !== "upsert") continue;
      if (filters.kinds && !filters.kinds.includes(item.kind)) continue;
      const title = String(item.title ?? "").toLowerCase();
      const labels = ((item.labels ?? []) as string[]).map((l) =>
        l.toLowerCase(),
      );
      if (!words.every((w) => [title, ...labels].some((h) => h.includes(w))))
        continue;
      if (
        filters.subject &&
        !title.includes(String(filters.subject).toLowerCase())
      )
        continue;
      if (
        filters.tags &&
        !filters.tags.some((t: string) => labels.includes(t.toLowerCase()))
      )
        continue;
      if (filters.thread) {
        const thread =
          (item.container as any)?.thread ??
          (item.links as any)?.provider_thread_id;
        if (thread !== filters.thread) continue;
      }
      if (filters.people) {
        const addrs = ((item.people ?? []) as any[]).map((p) =>
          String(p.address ?? p.handle ?? "").toLowerCase(),
        );
        if (
          !filters.people.some((p: string) => addrs.includes(p.toLowerCase()))
        )
          continue;
      }
      if (filters.dates) {
        const date =
          (item.dates as any)?.start_at ??
          (item.dates as any)?.sent_at ??
          (item.dates as any)?.created_at;
        const ms = date ? Date.parse(date) : null;
        if (
          filters.dates.from &&
          (ms === null || ms < Date.parse(filters.dates.from))
        )
          continue;
        if (
          filters.dates.to &&
          (ms === null || ms > Date.parse(filters.dates.to))
        )
          continue;
      }
      items.push({
        ...item,
        connection_id: id,
        source: c.source,
        matched: words,
      });
    }
  }
  const counts = new Map<string, number>();
  for (const i of items) {
    const key = `${i.source}|${i.kind}`;
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  const groups = [...counts].map(([key, count]) => {
    const [source, kind] = key.split("|");
    return { source, kind, count };
  });
  return new Response(
    JSON.stringify({
      groups,
      items,
      next_cursor: null,
      indexed_through: {},
      live_sources: [],
    }),
    { status: 200, headers: { "content-type": "application/json" } },
  );
}

function decodeClaim(token?: string): { sub: string } | null {
  if (!token) return null;
  try {
    return JSON.parse(Buffer.from(token.split(".")[1], "base64url").toString());
  } catch {
    return null;
  }
}

async function cleanup() {
  await prisma.engineOutbox.deleteMany();
  await prisma.engineConnection.deleteMany();
  await prisma.enginePerson.deleteMany();
  await prisma.calendarConnection.deleteMany({
    where: { emailAccountId: { startsWith: "engine-cal-" } },
  });
  await prisma.user.deleteMany({
    where: { id: { startsWith: "engine-cal-" } },
  });
}

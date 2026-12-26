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
  clients: new Map<string, any>(),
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
    }) => world.clients.get(connectionId).google,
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
    }) => world.clients.get(connectionId).microsoft,
  };
});

import prisma from "@/utils/prisma";
import { FakeCalendarAccount } from "@/__tests__/helpers/calendar-fake";
import { registerEngineFeed, unregisterEngineFeed } from "@/utils/engine/feed";
import { calendarFeed } from "@/utils/engine/calendar/calendar-feed";
import { runEngineCalendar } from "@/utils/engine/calendar/run";
import { createRunClock } from "@/utils/engine/run-clock";
import { runEngineSync } from "@/utils/engine/run";
import { searchEngine } from "@/utils/engine/search";

const MINUTE = 60 * 1000;
const user = `engine-cal-stub-${Math.random().toString(36).slice(2, 8)}`;
let clock = new Date("2026-12-25T10:00:00Z");

class Crash extends Error {}

vi.setConfig({ testTimeout: 120_000 });

describe.skipIf(!process.env.RUN_DB_TESTS || !process.env.ENGINE_STUB_URL)(
  "Engine calendar reader against the engine stand-in",
  () => {
    let account: FakeCalendarAccount;
    beforeEach(() => {
      registerEngineFeed("calendar", calendarFeed);
    });
    afterEach(() => unregisterEngineFeed("calendar"));
    afterAll(async () => {
      // Only this test's own rows: a shared database holds other tests' data.
      const person = await prisma.enginePerson.findFirst({
        where: { userId: user },
      });
      if (person) {
        await prisma.engineOutbox.deleteMany({
          where: { personId: person.id },
        });
        await prisma.engineConnection.deleteMany({
          where: { personId: person.id },
        });
        await prisma.enginePerson.deleteMany({ where: { id: person.id } });
      }
      await prisma.calendarConnection.deleteMany({
        where: { emailAccountId: user },
      });
      await prisma.user.deleteMany({ where: { id: user } });
    });

    it("600 events in three calendars through a stop and a replay: the stand-in holds exactly the window", async () => {
      await prisma.user.create({
        data: { id: user, email: `${user}@example.invalid` },
      });
      const authAccount = await prisma.account.create({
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
          accountId: authAccount.id,
        },
      });
      const connection = await prisma.calendarConnection.create({
        data: {
          provider: "google",
          email: `${user}@example.invalid`,
          emailAccountId: user,
          accessToken: "access-token",
          refreshToken: "refresh-token",
          expiresAt: new Date(clock.getTime() + 60 * MINUTE),
        },
      });
      account = new FakeCalendarAccount("google");
      for (const [i, calendarId] of ["cal-1", "cal-2", "cal-3"].entries()) {
        await prisma.calendar.create({
          data: {
            connectionId: connection.id,
            calendarId,
            name: calendarId,
            primary: i === 0,
          },
        });
        account.addCalendar({ calendarId, name: calendarId, primary: i === 0 });
      }
      world.clients.set(connection.id, account);
      for (let i = 0; i < 600; i++) {
        account.add({
          id: `e${String(i).padStart(3, "0")}`,
          calendarId: `cal-${(i % 3) + 1}`,
          start: "2026-12-20T10:00:00Z",
          end: "2026-12-20T11:00:00Z",
        });
      }

      account.beforeCall = (name, count) => {
        if (name === "events.list" && count === 2) throw new Crash();
      };
      await step();
      account.beforeCall = null;
      await step();
      expect(await held()).toHaveLength(600);

      // A replay sends nothing new and loses nothing. Only this connection's
      // marks are cleared, never another test's rows.
      const engineConnection = await prisma.engineConnection.findFirstOrThrow({
        where: { sourceRowId: connection.id },
      });
      await prisma.engineMailItem.updateMany({
        where: { connectionId: engineConnection.id },
        data: { mark: null },
      });
      await step();
      expect(await held()).toHaveLength(600);

      account.add({ id: "new-1", calendarId: "cal-1" });
      account.events.find((e) => e.id === "e002")!.cancelled = true;
      account.remove("e003");
      await step();
      expect(await held()).toHaveLength(599);
    });

    async function held() {
      const result = await searchEngine(user, { limit: 5000 });
      return result.items.map((i) => i.item_id).sort();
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
  },
);

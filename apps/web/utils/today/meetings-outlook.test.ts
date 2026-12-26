import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createTestLogger } from "@/__tests__/helpers";
import prisma from "@/utils/__mocks__/prisma";
import { loadMeetings } from "@/utils/today/meetings";

vi.mock("@/utils/prisma");

const graph = vi.hoisted(() => ({ value: [] as unknown[] }));
// The shape Graph answers calendarView with by default: UTC, no zone suffix,
// seven fractional digits.
vi.mock("@/utils/outlook/calendar-client", () => ({
  getCalendarClientWithRefresh: vi.fn(async () => ({
    api: () => ({
      query: () => ({
        top: () => ({
          orderby: () => ({ get: async () => ({ value: graph.value }) }),
        }),
      }),
    }),
  })),
}));

const originalZone = process.env.TZ;
const connection = {
  id: "cal-1",
  provider: "microsoft",
  accessToken: "a",
  refreshToken: "r",
  expiresAt: null,
};

async function load(timeZone: string, windowStart: string, windowEnd: string) {
  prisma.calendarConnection.findMany.mockResolvedValue([connection] as never);
  return loadMeetings({
    accounts: [{ id: "box-1" }],
    timeMin: new Date(windowStart),
    timeMax: new Date(windowEnd),
    timeZone,
    logger: createTestLogger(),
  });
}

describe("Outlook events in Today", () => {
  beforeEach(() => {
    prisma.calendarConnection.count.mockResolvedValue(0);
  });
  afterEach(() => {
    process.env.TZ = originalZone;
  });

  it.each([
    "UTC",
    "America/Los_Angeles",
    "Pacific/Auckland",
  ])("shows a timed event at the right time on a server in %s", async (serverZone) => {
    process.env.TZ = serverZone;
    graph.value = [
      {
        id: "sync",
        subject: "Sync",
        isAllDay: false,
        start: { dateTime: "2026-12-26T14:00:00.0000000", timeZone: "UTC" },
        end: { dateTime: "2026-12-26T14:30:00.0000000", timeZone: "UTC" },
      },
    ];
    const { events } = await load(
      "Europe/Paris",
      "2026-12-25T23:00:00Z",
      "2027-01-01T23:00:00Z",
    );
    expect(events[0]?.start).toBe("2026-12-26T14:00:00.000Z");
    expect(events[0]?.end).toBe("2026-12-26T14:30:00.000Z");
  });

  it.each([
    // Midnight on 26 December in the viewer's zone, as Graph gives it in UTC.
    [
      "America/Los_Angeles",
      "2026-12-26T08:00:00.0000000",
      "2026-12-27T08:00:00.0000000",
    ],
    [
      "Europe/Paris",
      "2026-12-25T23:00:00.0000000",
      "2026-12-26T23:00:00.0000000",
    ],
    [
      "Pacific/Auckland",
      "2026-12-25T11:00:00.0000000",
      "2026-12-26T11:00:00.0000000",
    ],
    ["UTC", "2026-12-26T00:00:00.0000000", "2026-12-27T00:00:00.0000000"],
  ])("puts an all-day event on 26 December for someone in %s", async (viewerZone, start, end) => {
    process.env.TZ = "America/Los_Angeles";
    graph.value = [
      {
        id: "holiday",
        subject: "Holiday",
        isAllDay: true,
        start: { dateTime: start, timeZone: "UTC" },
        end: { dateTime: end, timeZone: "UTC" },
      },
    ];
    const { events } = await load(
      viewerZone,
      "2026-12-24T00:00:00Z",
      "2027-01-01T00:00:00Z",
    );
    expect(events[0]).toMatchObject({
      allDayStart: "2026-12-26",
      allDayEnd: "2026-12-27",
    });
  });
});

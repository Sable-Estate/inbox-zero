import { beforeEach, describe, expect, it, vi } from "vitest";
import { createTestLogger } from "@/__tests__/helpers";
import prisma from "@/utils/__mocks__/prisma";
import {
  loadMeetings,
  parseMeetingWindow,
  toHttpsUrl,
} from "@/utils/today/meetings";
import type { CalendarEvent } from "@/utils/calendar/event-types";

vi.mock("@/utils/prisma");
const getConnections = vi.fn();
const fetchWindow = vi.fn();
vi.mock("@/utils/calendar/event-provider", () => ({
  getConnectedCalendarConnections: (id: string) => getConnections(id),
}));
vi.mock("@/utils/calendar/fetch-events-in-window", () => ({
  fetchCalendarEventsInWindow: (input: unknown) => fetchWindow(input),
}));

const accounts = [
  { id: "box-a", email: "a@example.com", provider: "google" },
  { id: "box-b", email: "b@example.com", provider: "google" },
];
const timeMin = new Date("2026-12-26T05:00:00Z");
const timeMax = new Date("2026-12-27T05:00:00Z");

function event(overrides: Partial<CalendarEvent>): CalendarEvent {
  return {
    id: "e1",
    title: "Planning",
    attendees: [],
    startTime: new Date("2026-12-26T15:00:00Z"),
    endTime: new Date("2026-12-26T16:00:00Z"),
    ...overrides,
  };
}

describe("meetings", () => {
  beforeEach(() => {
    getConnections.mockReset().mockResolvedValue([{ id: "cal" }]);
    fetchWindow.mockReset();
    prisma.calendarConnection.count.mockResolvedValue(0);
  });

  it("accepts at most 8 days, in order", () => {
    expect(
      parseMeetingWindow("2026-12-26T05:00:00Z", "2027-01-02T05:00:00Z"),
    ).toMatchObject({ ok: true });
    expect(
      parseMeetingWindow("2026-12-26T05:00:00Z", "2027-01-04T05:00:00Z"),
    ).toEqual({ ok: false });
    expect(
      parseMeetingWindow("2026-12-27T05:00:00Z", "2026-12-26T05:00:00Z"),
    ).toEqual({ ok: false });
    expect(parseMeetingWindow(null, "2026-12-26T05:00:00Z")).toEqual({
      ok: false,
    });
    expect(parseMeetingWindow("nope", "2026-12-26T05:00:00Z")).toEqual({
      ok: false,
    });
  });

  it("a javascript: link is no link", async () => {
    expect(toHttpsUrl("javascript:alert(1)")).toBeUndefined();
    expect(toHttpsUrl("http://example.com/x")).toBeUndefined();
    expect(toHttpsUrl("data:text/html,hi")).toBeUndefined();
    expect(toHttpsUrl("not a url")).toBeUndefined();
    expect(toHttpsUrl("https://example.com/x")).toBe("https://example.com/x");

    fetchWindow.mockResolvedValue({
      complete: true,
      events: [
        event({
          eventUrl: "javascript:alert(1)",
          videoConferenceLink: "https://meet.example.com/room",
        }),
      ],
    });
    const { events } = await loadMeetings({
      accounts: [accounts[0]],
      timeMin,
      timeMax,
      logger: createTestLogger(),
    });
    expect(events[0].url).toBeUndefined();
    expect(events[0].joinUrl).toBe("https://meet.example.com/room");
  });

  it("same meeting in two calendars once", async () => {
    fetchWindow.mockResolvedValue({
      complete: true,
      events: [event({ id: "x" })],
    });
    const { events } = await loadMeetings({
      accounts,
      timeMin,
      timeMax,
      logger: createTestLogger(),
    });
    expect(events).toHaveLength(1);
  });

  it("all-day, declined, running now, clock change", async () => {
    fetchWindow.mockResolvedValue({
      complete: true,
      events: [
        event({
          id: "late",
          title: "Late",
          startTime: new Date("2026-12-26T20:00:00Z"),
          endTime: new Date("2026-12-26T21:00:00Z"),
        }),
        event({ id: "declined", title: "Declined", userDeclined: true }),
        event({
          id: "declined-attendee",
          title: "Declined too",
          attendees: [{ email: "a@example.com", self: true, declined: true }],
        }),
        event({
          id: "holiday",
          title: "Holiday",
          isAllDay: true,
          startTime: new Date("2026-12-26T00:00:00Z"),
          endTime: new Date("2026-12-27T00:00:00Z"),
        }),
        event({
          id: "early",
          title: "Early",
          startTime: new Date("2026-12-26T14:00:00Z"),
          endTime: new Date("2026-12-26T14:30:00Z"),
        }),
      ],
    });
    const { events } = await loadMeetings({
      accounts: [accounts[0]],
      timeMin,
      timeMax,
      logger: createTestLogger(),
    });
    expect(events.map((e) => e.id)).toEqual(["holiday", "early", "late"]);
    expect(events[0]).toMatchObject({
      isAllDay: true,
      allDayStart: "2026-12-26",
      allDayEnd: "2026-12-27",
    });
  });

  it("one calendar and one mailbox fail: the rest shows", async () => {
    getConnections.mockImplementation(async (id: string) => {
      if (id === "box-b") throw new Error("db down");
      return [{ id: "cal" }];
    });
    fetchWindow.mockResolvedValue({
      complete: false,
      events: [event({ id: "ok" })],
    });
    const result = await loadMeetings({
      accounts: [
        ...accounts,
        { id: "box-c", email: "c@example.com", provider: "google" },
      ],
      timeMin,
      timeMax,
      logger: createTestLogger(),
    });
    expect(result.events.map((e) => e.id)).toContain("ok");
    expect(result.someUnreadable).toBe(true);
    expect(result.hasCalendar).toBe(true);
  });

  it("a calendar whose access ran out is said every time, not a quiet empty day", async () => {
    getConnections.mockResolvedValue([]);
    prisma.calendarConnection.count.mockResolvedValue(1);
    const result = await loadMeetings({
      accounts: [accounts[0]],
      timeMin,
      timeMax,
      logger: createTestLogger(),
    });
    expect(result).toMatchObject({ hasCalendar: true, someUnreadable: true });
  });

  it("no calendar linked is said, not an empty day", async () => {
    getConnections.mockResolvedValue([]);
    const result = await loadMeetings({
      accounts,
      timeMin,
      timeMax,
      logger: createTestLogger(),
    });
    expect(result).toMatchObject({
      hasCalendar: false,
      someUnreadable: false,
      events: [],
    });
    expect(fetchWindow).not.toHaveBeenCalled();
  });
});

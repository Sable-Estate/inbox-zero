import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createTestLogger } from "@/__tests__/helpers";
import prisma from "@/utils/__mocks__/prisma";
import { loadMeetings } from "@/utils/today/meetings";
import type { CalendarEvent } from "@/utils/calendar/event-types";

vi.mock("@/utils/prisma");
const getConnections = vi.hoisted(() => vi.fn());
const fetchWindow = vi.hoisted(() => vi.fn());
vi.mock("@/utils/calendar/event-provider", () => ({
  getConnectedCalendarConnections: getConnections,
}));
vi.mock("@/utils/calendar/fetch-events-in-window", () => ({
  fetchCalendarEventsInWindow: fetchWindow,
}));

const event = (id: string, title = "Planning"): CalendarEvent => ({
  id,
  title,
  attendees: [],
  startTime: new Date("2026-12-26T15:00:00Z"),
  endTime: new Date("2026-12-26T16:00:00Z"),
});
const input = (accounts: { id: string }[]) => ({
  accounts,
  timeMin: new Date("2026-12-26T05:00:00Z"),
  timeMax: new Date("2027-01-02T05:00:00Z"),
  timeZone: "UTC",
  logger: createTestLogger(),
});

describe("meetings limits", () => {
  beforeEach(() => {
    getConnections
      .mockReset()
      .mockResolvedValue([{ id: "cal", provider: "google" }]);
    fetchWindow.mockReset();
    prisma.calendarConnection.count.mockResolvedValue(0);
  });
  afterEach(() => vi.useRealTimers());

  it("shows two different events with the same title and time in one calendar", async () => {
    fetchWindow.mockResolvedValue({
      complete: true,
      events: [event("a"), event("b")],
    });
    const { events } = await loadMeetings(input([{ id: "box-a" }]));
    expect(events.map((row) => row.id)).toEqual(["a", "b"]);
  });

  it("still shows one copy of an event two mailboxes both hold", async () => {
    fetchWindow.mockResolvedValue({ complete: true, events: [event("a")] });
    const { events } = await loadMeetings(
      input([{ id: "box-a" }, { id: "box-b" }]),
    );
    expect(events).toHaveLength(1);
  });

  it("gives each calendar 8 seconds, shows the others and names the slow one", async () => {
    vi.useFakeTimers();
    fetchWindow.mockImplementation(({ emailAccountId }) =>
      emailAccountId === "box-b"
        ? new Promise(() => undefined)
        : Promise.resolve({ complete: true, events: [event("a")] }),
    );
    const pending = loadMeetings(input([{ id: "box-a" }, { id: "box-b" }]));
    await vi.advanceTimersByTimeAsync(8000);
    const result = await pending;
    expect(result.events).toHaveLength(1);
    expect(result.someUnreadable).toBe(true);
    expect(result.failedCalendars).toEqual([
      { emailAccountId: "box-b", provider: "google" },
    ]);
  });

  it("names the calendar that failed", async () => {
    fetchWindow.mockRejectedValue(new Error("down"));
    const result = await loadMeetings(input([{ id: "box-a" }]));
    expect(result.failedCalendars).toEqual([
      { emailAccountId: "box-a", provider: "google" },
    ]);
  });

  it("gives the look-up of calendar connections 8 seconds too, and names that mailbox", async () => {
    vi.useFakeTimers();
    getConnections.mockImplementation((id: string) =>
      id === "box-b"
        ? new Promise(() => undefined)
        : Promise.resolve([{ id: "cal", provider: "google" }]),
    );
    fetchWindow.mockResolvedValue({ complete: true, events: [event("a")] });
    const pending = loadMeetings(input([{ id: "box-a" }, { id: "box-b" }]));
    await vi.advanceTimersByTimeAsync(8000);
    const result = await pending;
    expect(result.events).toHaveLength(1);
    expect(result.someUnreadable).toBe(true);
    expect(result.failedCalendars).toEqual([
      { emailAccountId: "box-b", provider: "" },
    ]);
  });
});

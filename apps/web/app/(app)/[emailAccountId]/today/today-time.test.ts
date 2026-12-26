import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { MeetingRow } from "@/utils/today/meetings";
import { formatTodayTitle, getDayWindow, splitMeetings } from "./today-time";

const originalTz = process.env.TZ;
beforeEach(() => {
  process.env.TZ = "America/New_York";
});
afterEach(() => {
  if (originalTz === undefined) {
    delete process.env.TZ;
  } else {
    process.env.TZ = originalTz;
  }
});

function meeting(overrides: Partial<MeetingRow>): MeetingRow {
  return {
    id: "m",
    emailAccountId: "box",
    title: "Planning",
    start: "2026-12-25T15:00:00Z",
    end: "2026-12-25T16:00:00Z",
    isAllDay: false,
    ...overrides,
  };
}

describe("today's meetings", () => {
  it("all-day, declined, running now, clock change", () => {
    const now = new Date("2026-12-25T15:30:00Z");
    const { today, comingUp } = splitMeetings(
      [
        meeting({
          id: "holiday",
          isAllDay: true,
          allDayStart: "2026-12-25",
          allDayEnd: "2026-12-26",
          start: "2026-12-25T00:00:00Z",
          end: "2026-12-26T00:00:00Z",
        }),
        meeting({ id: "running" }),
        meeting({
          id: "over",
          start: "2026-12-25T13:00:00Z",
          end: "2026-12-25T14:00:00Z",
        }),
        meeting({
          id: "later",
          start: "2026-12-25T20:00:00Z",
          end: "2026-12-25T21:00:00Z",
        }),
        meeting({
          id: "tomorrow",
          start: "2026-12-26T15:00:00Z",
          end: "2026-12-26T16:00:00Z",
        }),
        meeting({
          id: "a",
          start: "2026-12-27T15:00:00Z",
          end: "2026-12-27T16:00:00Z",
        }),
        meeting({
          id: "b",
          start: "2026-12-28T15:00:00Z",
          end: "2026-12-28T16:00:00Z",
        }),
        meeting({
          id: "far",
          start: "2027-01-05T15:00:00Z",
          end: "2027-01-05T16:00:00Z",
        }),
      ],
      now,
    );
    expect(today.map((m) => m.id)).toEqual(["holiday", "running", "later"]);
    expect(today.find((m) => m.id === "running")?.isNow).toBe(true);
    expect(today.find((m) => m.id === "later")?.isNow).toBe(false);
    expect(comingUp.map((m) => m.id)).toEqual(["tomorrow", "a"]);

    // Late evening in New York is already tomorrow in UTC: the device day rules.
    const late = splitMeetings(
      [
        meeting({
          id: "evening",
          start: "2026-12-26T02:00:00Z",
          end: "2026-12-26T03:00:00Z",
        }),
      ],
      new Date("2026-12-26T01:00:00Z"),
    );
    expect(late.today.map((m) => m.id)).toEqual(["evening"]);
  });

  it("one day's all-day items do not push tomorrow's meeting out of Coming up", () => {
    const now = new Date("2026-12-25T15:00:00Z");
    const { comingUp } = splitMeetings(
      [
        meeting({
          id: "thu-a",
          isAllDay: true,
          allDayStart: "2026-12-29",
          allDayEnd: "2026-12-30",
          start: "2026-12-29T00:00:00Z",
          end: "2026-12-30T00:00:00Z",
        }),
        meeting({
          id: "fri-a",
          isAllDay: true,
          allDayStart: "2026-12-30",
          allDayEnd: "2026-12-31",
          start: "2026-12-30T00:00:00Z",
          end: "2026-12-31T00:00:00Z",
        }),
        meeting({
          id: "tomorrow",
          start: "2026-12-26T15:00:00Z",
          end: "2026-12-26T16:00:00Z",
        }),
      ],
      now,
    );
    expect(comingUp.map((m) => m.id)).toEqual(["tomorrow", "thu-a"]);
  });

  it("a day with a clock change is 23 or 25 hours, from midnight to midnight", () => {
    const spring = getDayWindow(new Date("2026-03-08T15:00:00Z"));
    expect(spring.dayEnd.getTime() - spring.dayStart.getTime()).toBe(
      23 * 3_600_000,
    );
    const autumn = getDayWindow(new Date("2026-11-01T15:00:00Z"));
    expect(autumn.dayEnd.getTime() - autumn.dayStart.getTime()).toBe(
      25 * 3_600_000,
    );
    const week = getDayWindow(new Date("2026-03-05T15:00:00Z"));
    expect(
      week.windowEnd.getTime() - week.dayStart.getTime(),
    ).toBeLessThanOrEqual(8 * 86_400_000);
    // A meeting just after midnight on the long day is still that day's.
    const { today } = splitMeetings(
      [
        meeting({
          id: "x",
          start: "2026-11-01T05:30:00Z",
          end: "2026-11-01T06:30:00Z",
        }),
      ],
      new Date("2026-11-01T05:10:00Z"),
    );
    expect(today.map((m) => m.id)).toEqual(["x"]);
  });

  it("writes the date as 'Friday, 25 December'", () => {
    expect(formatTodayTitle(new Date("2026-12-25T12:00:00Z"), "en")).toBe(
      "Friday, 25 December",
    );
  });
});

import { describe, expect, it } from "vitest";
import { findDueTime } from "@/utils/workflows/runner/schedule";
import { sendIdFor } from "@/utils/workflows/runner/send-id";

const monday8 = (zone: string) => ({
  type: "schedule" as const,
  days: [1],
  time: "08:00",
  time_zone: zone,
});

const at = (iso: string) => new Date(iso);

describe("findDueTime", () => {
  it("is due once the time has passed, and only after the last check", () => {
    // 2026-12-28 is a Monday.
    const due = findDueTime({
      trigger: monday8("Europe/Berlin"),
      checkedAt: at("2026-12-28T06:59:00Z"),
      now: at("2026-12-28T07:01:00Z"),
    });
    expect(due?.runKey).toBe("schedule:2026-12-28T08:00");
    expect(due?.at.toISOString()).toBe("2026-12-28T07:00:00.000Z");
    expect(due?.tooLate).toBe(false);
    expect(
      findDueTime({
        trigger: monday8("Europe/Berlin"),
        checkedAt: at("2026-12-28T07:00:00Z"),
        now: at("2026-12-28T07:01:00Z"),
      }),
    ).toBeNull();
  });

  it("reads Monday 08:00 in two zones", () => {
    const now = at("2026-12-28T16:30:00Z");
    const checkedAt = at("2026-12-28T00:00:00Z");
    const berlin = findDueTime({
      trigger: monday8("Europe/Berlin"),
      checkedAt,
      now,
    });
    const la = findDueTime({
      trigger: monday8("America/Los_Angeles"),
      checkedAt,
      now,
    });
    expect(berlin?.at.toISOString()).toBe("2026-12-28T07:00:00.000Z");
    expect(la?.at.toISOString()).toBe("2026-12-28T16:00:00.000Z");
    // Not yet 08:00 in Los Angeles at 13:30 UTC.
    expect(
      findDueTime({
        trigger: monday8("America/Los_Angeles"),
        checkedAt,
        now: at("2026-12-28T15:59:00Z"),
      }),
    ).toBeNull();
  });

  it("starts a time that is 40 minutes late, and marks two hours late", () => {
    const base = {
      trigger: monday8("UTC"),
      checkedAt: at("2026-12-28T07:00:00Z"),
    };
    expect(
      findDueTime({ ...base, now: at("2026-12-28T08:40:00Z") })?.tooLate,
    ).toBe(false);
    expect(
      findDueTime({ ...base, now: at("2026-12-28T10:00:00Z") })?.tooLate,
    ).toBe(true);
  });

  it("gives only the newest of several missed times", () => {
    const due = findDueTime({
      trigger: { ...monday8("UTC"), days: [0, 1, 2, 3, 4, 5, 6] },
      checkedAt: at("2026-12-20T00:00:00Z"),
      now: at("2026-12-28T12:00:00Z"),
    });
    expect(due?.runKey).toBe("schedule:2026-12-28T08:00");
  });

  it("moves a time inside the spring gap to the first minute after it", () => {
    // 2026-03-29 is the Sunday of the change in Berlin: 02:00 -> 03:00.
    const trigger = {
      type: "schedule" as const,
      days: [0],
      time: "02:30",
      time_zone: "Europe/Berlin",
    };
    const due = findDueTime({
      trigger,
      checkedAt: at("2026-03-29T00:00:00Z"),
      now: at("2026-03-29T05:00:00Z"),
    });
    expect(due?.at.toISOString()).toBe("2026-03-29T01:00:00.000Z");
    expect(due?.runKey).toBe("schedule:2026-03-29T02:30");
  });

  it("counts a time that comes twice at its first pass only", () => {
    // 2026-10-25 in Berlin: 03:00 -> 02:00, so 02:30 happens twice.
    const trigger = {
      type: "schedule" as const,
      days: [0],
      time: "02:30",
      time_zone: "Europe/Berlin",
    };
    const first = findDueTime({
      trigger,
      checkedAt: at("2026-10-24T22:00:00Z"),
      now: at("2026-10-25T00:31:00Z"),
    });
    expect(first?.at.toISOString()).toBe("2026-10-25T00:30:00.000Z");
    const again = findDueTime({
      trigger,
      checkedAt: first?.at ?? new Date(0),
      now: at("2026-10-25T01:31:00Z"),
    });
    expect(again).toBeNull();
  });

  it("runs nothing old on the first pass ever", () => {
    const now = at("2026-12-28T12:00:00Z");
    expect(
      findDueTime({ trigger: monday8("UTC"), checkedAt: now, now }),
    ).toBeNull();
  });

  it("does not run a time from before the workflow was switched on", () => {
    // Switched on at 10:00; the 08:00 of the same day is not worked off.
    const base = {
      trigger: monday8("UTC"),
      checkedAt: at("2026-12-28T07:00:00Z"),
      since: at("2026-12-28T10:00:00Z"),
    };
    expect(
      findDueTime({ ...base, now: at("2026-12-28T10:01:00Z") }),
    ).toBeNull();
    // Next Monday it runs.
    expect(
      findDueTime({
        ...base,
        checkedAt: at("2026-12-28T10:01:00Z"),
        now: at("2027-01-04T08:01:00Z"),
      })?.runKey,
    ).toBe("schedule:2027-01-04T08:00");
  });

  it("starts nothing on a day that is not chosen", () => {
    expect(
      findDueTime({
        trigger: monday8("UTC"),
        checkedAt: at("2026-12-28T09:00:00Z"),
        now: at("2026-12-29T23:00:00Z"),
      }),
    ).toBeNull();
    expect(
      findDueTime({
        trigger: { ...monday8("UTC"), days: [] },
        checkedAt: at("2026-12-01T00:00:00Z"),
        now: at("2026-12-29T23:00:00Z"),
      }),
    ).toBeNull();
  });

  it("reads days by the local date: Monday 08:00 in Auckland is Sunday in UTC", () => {
    const due = findDueTime({
      trigger: monday8("Pacific/Auckland"),
      checkedAt: at("2026-12-27T00:00:00Z"),
      now: at("2026-12-27T20:30:00Z"),
    });
    expect(due?.at.toISOString()).toBe("2026-12-27T19:00:00.000Z");
    expect(due?.runKey).toBe("schedule:2026-12-28T08:00");
  });

  it("moves a time inside a gap at midnight to 01:00", () => {
    // Beirut, 2026-03-29: 00:00 -> 01:00.
    const due = findDueTime({
      trigger: {
        type: "schedule",
        days: [0],
        time: "00:30",
        time_zone: "Asia/Beirut",
      },
      checkedAt: at("2026-03-28T12:00:00Z"),
      now: at("2026-03-28T23:00:00Z"),
    });
    expect(due?.at.toISOString()).toBe("2026-03-28T22:00:00.000Z");
  });

  it("walks a long gap in a bounded number of steps", () => {
    const due = findDueTime({
      trigger: monday8("UTC"),
      checkedAt: at("2020-01-01T00:00:00Z"),
      now: at("2026-12-28T09:00:00Z"),
    });
    expect(due?.runKey).toBe("schedule:2026-12-28T08:00");
    expect(due?.tooLate).toBe(false);
    const later = findDueTime({
      trigger: monday8("UTC"),
      checkedAt: at("2020-01-01T00:00:00Z"),
      now: at("2026-12-30T09:00:00Z"),
    });
    expect(later?.runKey).toBe("schedule:2026-12-28T08:00");
    expect(later?.tooLate).toBe(true);
  });

  it("ignores a time or zone that cannot be read", () => {
    expect(
      findDueTime({
        trigger: { ...monday8("UTC"), time: "8:00" },
        checkedAt: at("2026-12-28T00:00:00Z"),
        now: at("2026-12-28T23:00:00Z"),
      }),
    ).toBeNull();
    expect(
      findDueTime({
        trigger: { ...monday8("Nowhere/Land") },
        checkedAt: at("2026-12-28T00:00:00Z"),
        now: at("2026-12-28T23:00:00Z"),
      }),
    ).toBeNull();
  });
});

describe("sendIdFor", () => {
  it("is a stable v4-shaped uuid per run and step", () => {
    const id = sendIdFor("run-1", "step-1");
    expect(id).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
    );
    expect(sendIdFor("run-1", "step-1")).toBe(id);
    expect(sendIdFor("run-1", "step-2")).not.toBe(id);
  });
});

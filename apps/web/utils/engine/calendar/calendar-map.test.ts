import { describe, expect, it, vi } from "vitest";
import {
  deleteEventItem,
  googleEventItemId,
  mapGoogleEvent,
  mapMicrosoftEvent,
  microsoftEventItemId,
  placeLabel,
  type GoogleEvent,
  type MicrosoftEvent,
} from "@/utils/engine/calendar/calendar-map";

const baseGoogle: GoogleEvent = {
  id: "evt-1",
  iCalUID: "uid-1@example.invalid",
  summary: "Weekly sync",
  start: { dateTime: "2026-12-25T10:00:00Z" },
  end: { dateTime: "2026-12-25T11:00:00Z" },
  organizer: { email: "Boss@Example.invalid", displayName: "Boss" },
  attendees: [
    { email: "Me@Example.invalid", displayName: "Me" },
    { email: "boss@example.invalid", displayName: "Boss again" },
    { email: "room@example.invalid", displayName: "Room", resource: true },
  ],
  location: "Room 4",
  htmlLink: "https://calendar.google.com/event?eid=abc",
};

const scope = "conn-1";

describe("googleEventItemId", () => {
  it("is the same for one meeting in two calendars", () => {
    const a = googleEventItemId({ ...baseGoogle, id: "cal-a-evt" }, scope);
    const b = googleEventItemId({ ...baseGoogle, id: "cal-b-evt" }, scope);
    expect(a).toBe(b);
  });

  it("keeps a moved repeat's item, and tells two repeats apart", () => {
    const instance: GoogleEvent = {
      ...baseGoogle,
      recurringEventId: "series-1",
      originalStartTime: { dateTime: "2026-12-25T10:00:00Z" },
      start: { dateTime: "2026-12-25T10:00:00Z" },
    };
    const moved = {
      ...instance,
      id: "series-1_20261226T100000Z",
      start: { dateTime: "2026-12-26T10:00:00Z" },
    };
    const other = {
      ...instance,
      originalStartTime: { dateTime: "2027-01-01T10:00:00Z" },
    };
    expect(googleEventItemId(moved, scope)).toBe(
      googleEventItemId(instance, scope),
    );
    expect(googleEventItemId(other, scope)).not.toBe(
      googleEventItemId(instance, scope),
    );
  });

  it("without an iCalUID the event id is only unique inside its account", () => {
    const here = googleEventItemId({ id: "raw-id" }, "conn-a");
    expect(here).toBe(googleEventItemId({ id: "raw-id" }, "conn-a"));
    expect(here).not.toBe(googleEventItemId({ id: "raw-id" }, "conn-b"));
  });
});

describe("mapGoogleEvent", () => {
  it("maps people lower-case, organizer first, no rooms, nobody twice", () => {
    const mapped = mapGoogleEvent(baseGoogle, 5, scope)!;
    expect(mapped.item.people).toEqual([
      { address: "boss@example.invalid", name: "Boss", role: "organizer" },
      { address: "me@example.invalid", name: "Me", role: "attendee" },
    ]);
  });

  it("puts the place in the one label and the url in url", () => {
    const mapped = mapGoogleEvent(baseGoogle, 5, scope)!;
    expect(mapped.item.labels).toEqual(["Room 4"]);
    expect(mapped.item.url).toBe(baseGoogle.htmlLink);
    expect(mapped.item.kind).toBe("event");
    expect(mapped.item.dates).toEqual({
      start_at: "2026-12-25T10:00:00.000Z",
      end_at: "2026-12-25T11:00:00.000Z",
    });
  });

  it("names the series in container.thread and links.provider_thread_id", () => {
    const mapped = mapGoogleEvent(
      { ...baseGoogle, recurringEventId: "series-1" },
      5,
      scope,
    )!;
    expect(mapped.item.container).toEqual({ thread: "series-1" });
    expect(mapped.item.links).toEqual({ provider_thread_id: "series-1" });
  });

  it("keeps the mark stable across versions and changes it with content", () => {
    const a = mapGoogleEvent(baseGoogle, 5, scope)!;
    const b = mapGoogleEvent(baseGoogle, 999, scope)!;
    expect(a.mark).toBe(b.mark);
    const changed = mapGoogleEvent(
      { ...baseGoogle, summary: "Other" },
      5,
      scope,
    )!;
    expect(changed.mark).not.toBe(a.mark);
  });

  it("leaves out cancelled, workingLocation, focusTime, outOfOffice, birthday", () => {
    for (const eventType of [
      "workingLocation",
      "focusTime",
      "outOfOffice",
      "birthday",
    ]) {
      expect(mapGoogleEvent({ ...baseGoogle, eventType }, 1, scope)).toBeNull();
    }
    expect(
      mapGoogleEvent({ ...baseGoogle, status: "cancelled" }, 1, scope),
    ).toBeNull();
  });

  it("leaves out an event with neither title nor place", () => {
    expect(
      mapGoogleEvent(
        { ...baseGoogle, summary: undefined, location: undefined },
        1,
        scope,
      ),
    ).toBeNull();
    expect(
      mapGoogleEvent(
        { ...baseGoogle, summary: "  ", location: "https://meet.example/x" },
        1,
        scope,
      ),
    ).toBeNull();
  });

  it("reads an all-day event as midnight UTC of its own dates", () => {
    const mapped = mapGoogleEvent(
      {
        ...baseGoogle,
        start: { date: "2026-12-25" },
        end: { date: "2026-12-26" },
      },
      1,
      scope,
    )!;
    expect(mapped.item.dates).toEqual({
      start_at: "2026-12-25T00:00:00.000Z",
      end_at: "2026-12-26T00:00:00.000Z",
    });
  });
});

describe("mapMicrosoftEvent", () => {
  const base: MicrosoftEvent = {
    id: "ms-1",
    iCalUId: "ms-uid-1",
    subject: "Weekly sync",
    start: { dateTime: "2026-12-25T10:00:00.0000000" },
    end: { dateTime: "2026-12-25T11:00:00.0000000" },
    organizer: {
      emailAddress: { address: "Boss@Example.invalid", name: "Boss" },
    },
    attendees: [
      { emailAddress: { address: "Me@Example.invalid", name: "Me" } },
      { emailAddress: { address: "room@example.invalid" }, type: "resource" },
    ],
    location: { displayName: "Room 4" },
    webLink: "https://outlook.office.com/calendar/item/abc",
  };

  it("adds Z to the zone-less UTC time and maps people and place", () => {
    const mapped = mapMicrosoftEvent(base, 5, scope)!;
    expect(mapped.item.dates).toEqual({
      start_at: "2026-12-25T10:00:00.000Z",
      end_at: "2026-12-25T11:00:00.000Z",
    });
    expect(mapped.item.people).toEqual([
      { address: "boss@example.invalid", name: "Boss", role: "organizer" },
      { address: "me@example.invalid", name: "Me", role: "attendee" },
    ]);
    expect(mapped.item.labels).toEqual(["Room 4"]);
  });

  it("logs a time zone name it does not know, without its name or the event's words", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const mapped = mapMicrosoftEvent(
      {
        ...base,
        start: {
          dateTime: "2026-12-25T10:00:00.0000000",
          timeZone: "Made Up Zone Standard Time",
        },
      },
      5,
      scope,
    )!;
    // The time is kept as it came, read as UTC.
    expect(mapped.item.dates?.start_at).toBe("2026-12-25T10:00:00.000Z");
    expect(warn).toHaveBeenCalledOnce();
    const line = String(warn.mock.calls[0][0]);
    expect(line).not.toContain("Made Up Zone");
    expect(line).not.toContain("Weekly sync");
    warn.mockRestore();
  });

  it("converts a named zone to the instant it names, across a clock change", () => {
    // America/Los_Angeles is UTC-8 in winter and UTC-7 after the spring change.
    const winter = mapMicrosoftEvent(
      {
        ...base,
        start: {
          dateTime: "2026-01-15T09:00:00.0000000",
          timeZone: "America/Los_Angeles",
        },
        end: {
          dateTime: "2026-01-15T10:00:00.0000000",
          timeZone: "America/Los_Angeles",
        },
      },
      1,
      scope,
    )!;
    expect(winter.item.dates).toEqual({
      start_at: "2026-01-15T17:00:00.000Z",
      end_at: "2026-01-15T18:00:00.000Z",
    });
    const summer = mapMicrosoftEvent(
      {
        ...base,
        start: {
          dateTime: "2026-07-15T09:00:00.0000000",
          timeZone: "America/Los_Angeles",
        },
        end: {
          dateTime: "2026-07-15T10:00:00.0000000",
          timeZone: "America/Los_Angeles",
        },
      },
      1,
      scope,
    )!;
    expect(summer.item.dates?.start_at).toBe("2026-07-15T16:00:00.000Z");
    // The day before and the day after the 2026-03-08 spring change.
    const before = mapMicrosoftEvent(
      {
        ...base,
        start: {
          dateTime: "2026-03-07T09:00:00.0000000",
          timeZone: "America/Los_Angeles",
        },
      },
      1,
      scope,
    )!;
    const after = mapMicrosoftEvent(
      {
        ...base,
        start: {
          dateTime: "2026-03-08T09:00:00.0000000",
          timeZone: "America/Los_Angeles",
        },
      },
      1,
      scope,
    )!;
    expect(before.item.dates?.start_at).toBe("2026-03-07T17:00:00.000Z");
    expect(after.item.dates?.start_at).toBe("2026-03-08T16:00:00.000Z");
  });

  it("never takes a named zone's wall time as UTC, and still reads UTC as UTC", () => {
    const named = mapMicrosoftEvent(
      {
        ...base,
        start: {
          dateTime: "2026-01-15T09:00:00.0000000",
          timeZone: "America/Los_Angeles",
        },
      },
      1,
      scope,
    )!;
    expect(named.item.dates?.start_at).not.toBe("2026-01-15T09:00:00.000Z");
    const utc = mapMicrosoftEvent(
      {
        ...base,
        start: { dateTime: "2026-01-15T09:00:00.0000000", timeZone: "UTC" },
      },
      1,
      scope,
    )!;
    expect(utc.item.dates?.start_at).toBe("2026-01-15T09:00:00.000Z");
  });

  it("reads a Windows zone name like the IANA zone it stands for, in winter and summer, and UTC stays", () => {
    const startsIn = (timeZone: string, dateTime: string) =>
      mapMicrosoftEvent(
        {
          ...base,
          start: { dateTime, timeZone },
          end: { dateTime, timeZone },
        },
        1,
        scope,
      )!.item.dates;
    for (const dateTime of [
      "2026-01-15T09:00:00.0000000",
      "2026-07-15T09:00:00.0000000",
    ])
      expect(startsIn("Pacific Standard Time", dateTime)).toEqual(
        startsIn("America/Los_Angeles", dateTime),
      );
    expect(
      startsIn("Pacific Standard Time", "2026-01-15T09:00:00.0000000")
        ?.start_at,
    ).toBe("2026-01-15T17:00:00.000Z");
    expect(startsIn("UTC", "2026-01-15T09:00:00.0000000")?.start_at).toBe(
      "2026-01-15T09:00:00.000Z",
    );
  });

  it("gives each repeat its own item from its own iCalUId", () => {
    expect(microsoftEventItemId({ ...base, iCalUId: "a" }, scope)).not.toBe(
      microsoftEventItemId({ ...base, iCalUId: "b" }, scope),
    );
  });

  it("without an iCalUId the event id is only unique inside its account", () => {
    const here = microsoftEventItemId({ id: "raw-id" }, "conn-a");
    expect(here).toBe(microsoftEventItemId({ id: "raw-id" }, "conn-a"));
    expect(here).not.toBe(microsoftEventItemId({ id: "raw-id" }, "conn-b"));
  });

  it("names the series from seriesMasterId", () => {
    const mapped = mapMicrosoftEvent(
      { ...base, seriesMasterId: "master-1" },
      1,
      scope,
    )!;
    expect(mapped.item.container).toEqual({ thread: "master-1" });
  });

  it("leaves out cancelled events and reads all-day as midnight UTC", () => {
    expect(
      mapMicrosoftEvent({ ...base, isCancelled: true }, 1, scope),
    ).toBeNull();
    const allDay = mapMicrosoftEvent(
      {
        ...base,
        isAllDay: true,
        start: { dateTime: "2026-12-25T00:00:00.0000000" },
        end: { dateTime: "2026-12-26T00:00:00.0000000" },
      },
      1,
      scope,
    )!;
    expect(allDay.item.dates).toEqual({
      start_at: "2026-12-25T00:00:00.000Z",
      end_at: "2026-12-26T00:00:00.000Z",
    });
  });
});

describe("placeLabel", () => {
  it("keeps a real place and drops one holding a web address", () => {
    expect(placeLabel("Room 4")).toBe("Room 4");
    expect(placeLabel("https://meet.example/x")).toBeUndefined();
    expect(placeLabel("Join www.example.invalid")).toBeUndefined();
    expect(placeLabel("  ")).toBeUndefined();
  });
});

describe("deleteEventItem", () => {
  it("is a delete of the event kind", () => {
    expect(deleteEventItem("x", 7)).toEqual({
      item_id: "x",
      kind: "event",
      version: 7,
      op: "delete",
    });
  });
});

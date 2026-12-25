import { describe, expect, it } from "vitest";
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

describe("googleEventItemId", () => {
  it("is the same for one meeting in two calendars", () => {
    const a = googleEventItemId({ ...baseGoogle, id: "cal-a-evt" });
    const b = googleEventItemId({ ...baseGoogle, id: "cal-b-evt" });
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
    expect(googleEventItemId(moved)).toBe(googleEventItemId(instance));
    expect(googleEventItemId(other)).not.toBe(googleEventItemId(instance));
  });

  it("falls back to the event id without an iCalUID", () => {
    expect(googleEventItemId({ id: "raw-id" })).toBe("raw-id");
  });
});

describe("mapGoogleEvent", () => {
  it("maps people lower-case, organizer first, no rooms, nobody twice", () => {
    const mapped = mapGoogleEvent(baseGoogle, 5)!;
    expect(mapped.item.people).toEqual([
      { address: "boss@example.invalid", name: "Boss", role: "organizer" },
      { address: "me@example.invalid", name: "Me", role: "attendee" },
    ]);
  });

  it("puts the place in the one label and the url in url", () => {
    const mapped = mapGoogleEvent(baseGoogle, 5)!;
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
    )!;
    expect(mapped.item.container).toEqual({ thread: "series-1" });
    expect(mapped.item.links).toEqual({ provider_thread_id: "series-1" });
  });

  it("keeps the mark stable across versions and changes it with content", () => {
    const a = mapGoogleEvent(baseGoogle, 5)!;
    const b = mapGoogleEvent(baseGoogle, 999)!;
    expect(a.mark).toBe(b.mark);
    const changed = mapGoogleEvent({ ...baseGoogle, summary: "Other" }, 5)!;
    expect(changed.mark).not.toBe(a.mark);
  });

  it("leaves out cancelled, workingLocation, focusTime, outOfOffice, birthday", () => {
    for (const eventType of [
      "workingLocation",
      "focusTime",
      "outOfOffice",
      "birthday",
    ]) {
      expect(mapGoogleEvent({ ...baseGoogle, eventType }, 1)).toBeNull();
    }
    expect(
      mapGoogleEvent({ ...baseGoogle, status: "cancelled" }, 1),
    ).toBeNull();
  });

  it("leaves out an event with neither title nor place", () => {
    expect(
      mapGoogleEvent(
        { ...baseGoogle, summary: undefined, location: undefined },
        1,
      ),
    ).toBeNull();
    expect(
      mapGoogleEvent(
        { ...baseGoogle, summary: "  ", location: "https://meet.example/x" },
        1,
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
    const mapped = mapMicrosoftEvent(base, 5)!;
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

  it("gives each repeat its own item from its own iCalUId", () => {
    expect(microsoftEventItemId({ ...base, iCalUId: "a" })).not.toBe(
      microsoftEventItemId({ ...base, iCalUId: "b" }),
    );
  });

  it("names the series from seriesMasterId", () => {
    const mapped = mapMicrosoftEvent(
      { ...base, seriesMasterId: "master-1" },
      1,
    )!;
    expect(mapped.item.container).toEqual({ thread: "master-1" });
  });

  it("leaves out cancelled events and reads all-day as midnight UTC", () => {
    expect(mapMicrosoftEvent({ ...base, isCancelled: true }, 1)).toBeNull();
    const allDay = mapMicrosoftEvent(
      {
        ...base,
        isAllDay: true,
        start: { dateTime: "2026-12-25T00:00:00.0000000" },
        end: { dateTime: "2026-12-26T00:00:00.0000000" },
      },
      1,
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

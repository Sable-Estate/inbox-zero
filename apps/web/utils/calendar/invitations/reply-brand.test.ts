import { describe, expect, it, vi } from "vitest";
import ICAL from "ical.js";
import {
  createCalendarReply,
  parseCalendarInvitation,
} from "@/utils/calendar/invitations/parser";

vi.mock("@/utils/branding", () => ({ BRAND_NAME: "AcmeMail" }));

const invite = [
  "BEGIN:VCALENDAR",
  "VERSION:2.0",
  "METHOD:REQUEST",
  "BEGIN:VEVENT",
  "UID:meeting@example.com",
  "SEQUENCE:0",
  "DTSTAMP:20260901T120000Z",
  "DTSTART:20260910T120000Z",
  "DTEND:20260910T130000Z",
  "ORGANIZER:mailto:organizer@example.com",
  "ATTENDEE;RSVP=TRUE:mailto:user@example.com",
  "SUMMARY:Planning",
  "END:VEVENT",
  "END:VCALENDAR",
].join("\r\n");

describe("calendar reply product id", () => {
  it("names the configured brand", () => {
    const parsed = parseCalendarInvitation(invite, "user@example.com")!;
    const reply = new ICAL.Component(
      ICAL.parse(createCalendarReply(parsed, "accepted")),
    );
    expect(reply.getFirstPropertyValue("prodid")).toBe(
      "-//AcmeMail//Calendar//EN",
    );
  });
});

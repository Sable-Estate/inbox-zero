import { describe, expect, it } from "vitest";
import {
  failedNoticeNamesRecipient,
  getAutomaticKind,
} from "@/utils/reply-tracker/automatic-message";

const base = { from: "Sam <sam@example.com>" };
const kind = (headers: Record<string, string>) =>
  getAutomaticKind({
    headers: { ...base, date: "", to: "", subject: "", ...headers },
  });

describe("getAutomaticKind", () => {
  it("treats a person's mail as a real answer", () => {
    expect(kind({})).toBeNull();
    expect(kind({ "auto-submitted": "no" })).toBeNull();
    expect(kind({ precedence: "first-class" })).toBeNull();
  });

  it.each([
    [{ precedence: "bulk" }],
    [{ precedence: "Bulk" }],
    [{ precedence: "junk" }],
    [{ precedence: "list" }],
  ])("a person's reply marked %j is still a real answer", (headers) => {
    expect(kind(headers)).toBeNull();
  });

  it.each([
    [{ "auto-submitted": "auto-replied" }],
    [{ "auto-submitted": "auto-generated" }],
    [{ "x-autoreply": "yes" }],
    [{ "x-autorespond": "yes" }],
    [{ precedence: "auto_reply" }],
  ])("marks %j as automatic", (headers) => {
    expect(kind(headers)).toBe("automatic");
  });

  it("reads a notice from the mail system with the failure header as a failed delivery", () => {
    expect(
      kind({
        from: "Mail Delivery <MAILER-DAEMON@example.com>",
        "auto-submitted": "auto-replied",
        "x-failed-recipients": "pat@example.com",
      }),
    ).toBe("failed-delivery");
  });

  it.each([
    "mailer-daemon@example.com",
    "postmaster@example.com",
    "MicrosoftExchange329e71ec88ae4615bbc36ab6ce41109e@example.com",
  ])("reads a notice from %s without the failure header as automatic, in any language", (from) => {
    expect(kind({ from, subject: "Zustellung verzögert" })).toBe("automatic");
  });
});

describe("failedNoticeNamesRecipient", () => {
  const notice = (failed: string) => ({
    headers: {
      from: "mailer-daemon@example.com",
      date: "",
      to: "",
      subject: "",
      "x-failed-recipients": failed,
    },
  });
  const sent = (to: string) => ({
    headers: { from: "a@example.com", date: "", subject: "", to },
  });

  it("compares by address without capitals", () => {
    expect(
      failedNoticeNamesRecipient({
        notice: notice("PAT@Example.com"),
        sent: sent("Pat Example <pat@example.com>, lee@example.com"),
      }),
    ).toBe(true);
  });

  it("does not count a recipient that was only in copy", () => {
    expect(
      failedNoticeNamesRecipient({
        notice: notice("kim@example.com"),
        sent: {
          headers: {
            ...sent("pat@example.com").headers,
            cc: "kim@example.com",
          },
        },
      }),
    ).toBe(false);
  });
});

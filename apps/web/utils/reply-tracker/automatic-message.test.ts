import { describe, expect, it } from "vitest";
import { getAutomaticKind } from "@/utils/reply-tracker/automatic-message";

const base = { from: "Sam <sam@example.com>", subject: "Re: Plan" };
const kind = (headers: Record<string, string>, subject = "Re: Plan") =>
  getAutomaticKind({
    headers: { ...base, date: "", to: "", ...headers },
    subject,
  });

describe("getAutomaticKind", () => {
  it("treats a person's mail as a real answer", () => {
    expect(kind({})).toBeNull();
    expect(kind({ "auto-submitted": "no" })).toBeNull();
    expect(kind({ precedence: "first-class" })).toBeNull();
  });

  it.each([
    [{ "auto-submitted": "auto-replied" }],
    [{ "auto-submitted": "auto-generated" }],
    [{ "x-autoreply": "yes" }],
    [{ "x-autorespond": "yes" }],
    [{ precedence: "auto_reply" }],
    [{ precedence: "Bulk" }],
    [{ precedence: "junk" }],
  ])("marks %j as automatic", (headers) => {
    expect(kind(headers)).toBe("automatic");
  });

  it("reads a notice from the mail system as a failed delivery, even with automatic marks", () => {
    expect(
      kind({
        from: "Mail Delivery <MAILER-DAEMON@example.com>",
        "auto-submitted": "auto-replied",
      }),
    ).toBe("failed-delivery");
    expect(kind({ from: "postmaster@example.com" })).toBe("failed-delivery");
  });

  it("reads a delay notice as automatic", () => {
    expect(
      kind(
        { from: "mailer-daemon@example.com" },
        "Delivery Status Notification (Delay)",
      ),
    ).toBe("automatic");
  });
});

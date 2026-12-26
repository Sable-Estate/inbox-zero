import { describe, expect, it } from "vitest";
import {
  gmailMessageSignals,
  isAutomaticByHeaders,
  isFailedDeliveryMessageClass,
  outlookMessageSignals,
} from "./message-signals";

const lookup = (headers: Record<string, string>) => (name: string) =>
  headers[name];
const b64 = (text: string) => Buffer.from(text).toString("base64url");

describe("isAutomaticByHeaders", () => {
  it.each([
    [{ "auto-submitted": "auto-replied" }, true],
    [{ "auto-submitted": "auto-generated" }, true],
    [{ "auto-submitted": "no" }, false],
    [{ "auto-submitted": "No" }, false],
    [{ "x-autoreply": "yes" }, true],
    [{ "x-autorespond": "yes" }, true],
    [{ precedence: "auto_reply" }, true],
    [{ precedence: "Bulk" }, true],
    [{ precedence: "junk" }, true],
    [{ precedence: "list" }, false],
    [{}, false],
  ])("%j gives %s", (headers, expected) => {
    expect(isAutomaticByHeaders(lookup(headers))).toBe(expected);
  });
});

describe("isFailedDeliveryMessageClass", () => {
  it.each([
    ["REPORT.IPM.Note.NDR", true],
    ["report.ipm.note.ndr", true],
    ["REPORT.IPM.Note.DR", false],
    ["REPORT.IPM.Note.Delayed.DR", false],
    ["REPORT.IPM.Note.IPNRN", false],
    ["IPM.Note", false],
    ["IPM.Note.NDR", false],
    [undefined, false],
  ])("%s gives %s", (messageClass, expected) => {
    expect(isFailedDeliveryMessageClass(messageClass)).toBe(expected);
  });
});

describe("outlookMessageSignals", () => {
  it("reads the class and the headers", () => {
    expect(
      outlookMessageSignals({
        internetMessageHeaders: [{ name: "Precedence", value: "bulk" }],
        extendedProperties: [
          { id: "String 0x001A", value: "REPORT.IPM.Note.NDR" },
        ],
      }),
    ).toEqual({ automatic: true, deliveryFailed: true });
  });

  it("knows nothing without the headers or the class", () => {
    expect(outlookMessageSignals({})).toEqual({});
    expect(
      outlookMessageSignals({
        internetMessageHeaders: [],
        extendedProperties: [
          { id: "String 0x001A", value: "REPORT.IPM.Note.Delayed" },
        ],
      }),
    ).toEqual({ automatic: false });
  });

  it("does not take a Gmail-style report as failed without the class", () => {
    expect(
      outlookMessageSignals({
        internetMessageHeaders: [
          { name: "Content-Type", value: "multipart/report" },
          { name: "From", value: "mailer-daemon@googlemail.com" },
        ],
      }).deliveryFailed,
    ).toBeUndefined();
  });
});

describe("gmailMessageSignals", () => {
  const header = (name: string, value: string) => ({ name, value });
  const report = (
    status: string | null,
    headers = [
      header("From", "Mail Delivery Subsystem <mailer-daemon@googlemail.com>"),
    ],
  ) => ({
    mimeType: "multipart/report",
    headers,
    parts: [
      { mimeType: "text/plain", body: { size: 10 } },
      {
        mimeType: "message/delivery-status",
        body:
          status === null
            ? { attachmentId: "x", size: 5 }
            : { data: b64(status), size: 5 },
      },
    ],
  });

  it("reads Action: failed from the delivery status part", () => {
    const signals = gmailMessageSignals(
      report(
        "Reporting-MTA: dns; example.com\n\nFinal-Recipient: rfc822; a@example.com\nAction: failed\nStatus: 5.1.1",
      ),
    );
    expect(signals.deliveryFailed).toBe(true);
  });

  it("never counts Action: delayed", () => {
    const signals = gmailMessageSignals(
      report(
        "Final-Recipient: rfc822; a@example.com\nAction: delayed\nStatus: 4.4.1",
        [
          header("From", "mailer-daemon@googlemail.com"),
          header("X-Failed-Recipients", "a@example.com"),
          header("Subject", "Delivery Status Notification (Failure)"),
        ],
      ),
    );
    expect(signals.deliveryFailed).toBeUndefined();
  });

  it("falls back to the exact Google sender when the part's text is not handed over", () => {
    const failure = [
      header("From", "Mail Delivery Subsystem <mailer-daemon@googlemail.com>"),
      header("X-Failed-Recipients", "a@example.com"),
      header("Subject", "Delivery Status Notification (Failure)"),
    ];
    expect(gmailMessageSignals(report(null, failure)).deliveryFailed).toBe(
      true,
    );
    expect(
      gmailMessageSignals(
        report(
          null,
          failure.map((h) =>
            h.name === "Subject"
              ? header("Subject", "Delivery Status Notification (Delay)")
              : h,
          ),
        ),
      ).deliveryFailed,
    ).toBeUndefined();
    expect(
      gmailMessageSignals(
        report(
          null,
          failure.map((h) =>
            h.name === "From" ? header("From", "mailer-daemon@example.com") : h,
          ),
        ),
      ).deliveryFailed,
    ).toBeUndefined();
    expect(
      gmailMessageSignals(
        report(
          null,
          failure.filter((h) => h.name !== "X-Failed-Recipients"),
        ),
      ).deliveryFailed,
    ).toBeUndefined();
  });

  it("tells an automatic message from a normal one, and knows nothing from metadata", () => {
    const base = { mimeType: "text/plain", body: { size: 3, data: b64("hi") } };
    expect(
      gmailMessageSignals({
        ...base,
        headers: [header("Auto-Submitted", "auto-replied")],
      }).automatic,
    ).toBe(true);
    expect(
      gmailMessageSignals({ ...base, headers: [header("Subject", "Hi")] })
        .automatic,
    ).toBe(false);
    expect(
      gmailMessageSignals({
        mimeType: "multipart/alternative",
        headers: [header("Subject", "Hi")],
        body: { size: 0 },
      }),
    ).toEqual({});
  });
});

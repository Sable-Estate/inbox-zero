import { afterEach, describe, expect, it } from "vitest";
import { buildReplyQuote, formatEmailDate } from "@/utils/email/reply-quote";
import { forwardEmailHtml, forwardEmailText } from "@/utils/gmail/forward";
import { createReplyContent } from "@/utils/gmail/reply";
import { createOutlookReplyContent } from "@/utils/outlook/reply";
import { buildReplyMessageText } from "@/utils/gmail/mail";
import type { ParsedMessage } from "@/utils/types";

const originalTz = process.env.TZ;
afterEach(() => {
  process.env.TZ = originalTz;
});

const message = {
  id: "m1",
  threadId: "t1",
  headers: {
    date: "Tue, 22 Dec 2026 01:57:00 +0000",
    from: "Ann <ann@example.com>",
    to: "Bob <bob@example.com>",
    subject: "Hi",
  },
  textPlain: "Body",
  textHtml: "<p>Body</p>",
} as unknown as ParsedMessage;

describe("formatEmailDate", () => {
  it("prints winter time in New York with EST", () => {
    expect(formatEmailDate(new Date("2026-12-22T01:57:00Z"))).toBe(
      "Mon, Dec 21, 2026 at 8:57 PM EST",
    );
  });

  it("prints summer time with EDT", () => {
    expect(
      formatEmailDate(new Date("2026-07-01T01:30:00Z"), "America/New_York"),
    ).toBe("Tue, Jun 30, 2026 at 9:30 PM EDT");
  });

  it.each([
    "UTC",
    "Asia/Kolkata",
  ])("does not depend on the server zone (%s)", (tz) => {
    process.env.TZ = tz;
    expect(formatEmailDate(new Date("2026-12-22T01:57:00Z"))).toBe(
      "Mon, Dec 21, 2026 at 8:57 PM EST",
    );
  });

  it("uses the account's zone and falls back when it is invalid", () => {
    expect(
      formatEmailDate(new Date("2026-12-22T01:57:00Z"), "America/Los_Angeles"),
    ).toBe("Mon, Dec 21, 2026 at 5:57 PM PST");
    expect(formatEmailDate(new Date("2026-12-22T01:57:00Z"), "Not/AZone")).toBe(
      "Mon, Dec 21, 2026 at 8:57 PM EST",
    );
  });
});

describe("quoted date in every header", () => {
  const expected = "Mon, Dec 21, 2026 at 8:57 PM EST";

  it("matches in reply, reply all text, forward HTML and forward text, Gmail and Outlook", () => {
    process.env.TZ = "UTC";
    const gmailReply = createReplyContent({ message, textContent: "x" });
    const outlookReply = createOutlookReplyContent({
      message,
      textContent: "x",
    });
    for (const output of [
      gmailReply.html,
      gmailReply.text,
      outlookReply.html,
      outlookReply.text,
      buildReplyMessageText({ message, textContent: "x" }),
      forwardEmailHtml({ content: "", message }),
      forwardEmailText({ content: "", message }),
    ]) {
      expect(output).toContain(expected);
    }
  });

  it("uses the zone passed in", () => {
    expect(
      forwardEmailHtml({ content: "", message, timeZone: "Asia/Kolkata" }),
    ).toContain("Tue, Dec 22, 2026 at 7:27 AM GMT+5:30");
  });
});

describe("buildReplyQuote", () => {
  it("unwraps full html documents so nested html/head/body tags are not placed inside a blockquote", () => {
    const result = buildReplyQuote({
      textContent: "Thanks!",
      message: {
        headers: {
          from: "Sender <sender@example.com>",
          date: "2026-12-10T10:46:00.000Z",
        },
        textPlain: "Welcome to Inbox Zero",
        textHtml: `<!doctype html>
<html lang="und" style="background-color:transparent">
  <head>
    <title>Welcome</title>
    <style>body { margin: 0; }</style>
  </head>
  <body class="email-body" style="word-spacing:normal;background-color:transparent">
    <div>Welcome to Inbox Zero</div>
  </body>
</html>`,
      },
    });

    expect(result.quotedContentHtml).not.toMatch(
      /<(?:!doctype|\/?(?:html|head|body))\b/i,
    );
    expect(result.quotedContentHtml).not.toContain("<style>");
    expect(result.quotedContentHtml).toContain(
      "<div>Welcome to Inbox Zero</div>",
    );
  });
});

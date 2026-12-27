import { describe, expect, it } from "vitest";
import type { MailMessage } from "./contract";
import {
  forwardSeed,
  replySeed,
  splitAddresses,
} from "./views/emails/compose-seed";

const message: MailMessage = {
  id: "m1",
  threadId: "t1",
  subject: "Plan",
  from: '"Sam Lee" <sam@example.test>',
  to: "me@example.test, Kim <kim@example.test>",
  cc: "Ana <ana@example.test>, me@example.test",
  replyTo: "",
  date: "2026-12-26T10:00:00Z",
  snippet: "",
  body: "Line one\nLine two",
  unread: false,
  draftId: null,
};
const own = { id: "acct", email: "me@example.test" };

describe("compose seeds", () => {
  it("splits at commas outside quotes", () => {
    expect(splitAddresses('"Lee, Sam" <s@x.test>, k@x.test')).toEqual([
      '"Lee, Sam" <s@x.test>',
      "k@x.test",
    ]);
  });

  it("replies to the sender with a threaded subject and a quote", () => {
    const seed = replySeed(message, own, false);
    expect(seed.to).toBe('"Sam Lee" <sam@example.test>');
    expect(seed.cc).toBe("");
    expect(seed.subject).toBe("Re: Plan");
    expect(seed.replyToMessageId).toBe("m1");
    expect(seed.body).toContain("> Line one");
  });

  it("replies to all without the person's own address", () => {
    const seed = replySeed(message, own, true);
    expect(seed.to).toBe(
      '"Sam Lee" <sam@example.test>, Kim <kim@example.test>',
    );
    expect(seed.cc).toBe("Ana <ana@example.test>");
  });

  it("replies to one's own last mail to the people it was sent to", () => {
    const mine: MailMessage = {
      ...message,
      from: "Me <me@example.test>",
      to: "Sam <sam@example.test>, Kim <kim@example.test>",
      cc: "Ana <ana@example.test>",
    };
    const reply = replySeed(mine, own, false);
    expect(reply.to).toBe("Sam <sam@example.test>, Kim <kim@example.test>");
    expect(reply.cc).toBe("");
    const all = replySeed(mine, own, true);
    expect(all.to).toBe("Sam <sam@example.test>, Kim <kim@example.test>");
    expect(all.cc).toBe("Ana <ana@example.test>");
  });

  it("does not repeat Re: and forwards without a recipient or thread", () => {
    expect(
      replySeed({ ...message, subject: "RE: Plan" }, own, false).subject,
    ).toBe("RE: Plan");
    const forward = forwardSeed(message, own);
    expect(forward.subject).toBe("Fwd: Plan");
    expect(forward.to).toBe("");
    expect(forward.replyToMessageId).toBeUndefined();
    expect(forward.body).toContain("Forwarded message");
  });
});

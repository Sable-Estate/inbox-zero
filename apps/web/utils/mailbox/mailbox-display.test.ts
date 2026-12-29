import { describe, expect, it } from "vitest";
import {
  MAILBOX_COLORS,
  MAILBOX_NAME_MAX_LENGTH,
  getMailboxDisplays,
} from "@/utils/mailbox/mailbox-display";

const base = { image: null, name: "Sender Name" };

describe("getMailboxDisplays", () => {
  it("uses the part before the @ and keeps the sender's name out of it", () => {
    const [a] = getMailboxDisplays([
      {
        ...base,
        id: "a1",
        email: "alex@example.com",
        mailboxName: null,
        mailboxColor: null,
      },
    ]);
    expect(a.name).toBe("alex");
  });

  it("tells two mailboxes with the same part before the @ apart", () => {
    const [a, b] = getMailboxDisplays([
      {
        ...base,
        id: "a1",
        email: "alex@work.example.com",
        mailboxName: null,
        mailboxColor: null,
      },
      {
        ...base,
        id: "a2",
        email: "alex@home.example.org",
        mailboxName: null,
        mailboxColor: null,
      },
    ]);
    expect(a.name).not.toBe(b.name);
    expect(a.name).toContain("work");
    expect(b.name).toContain("home");
  });

  it("prefers the name and colour the person chose, cut to 24 letters", () => {
    const [a] = getMailboxDisplays([
      {
        ...base,
        id: "a1",
        email: "alex@example.com",
        mailboxName: "W".repeat(40),
        mailboxColor: MAILBOX_COLORS[3].id,
      },
    ]);
    expect(a.name).toHaveLength(MAILBOX_NAME_MAX_LENGTH);
    expect(a.color).toBe(MAILBOX_COLORS[3]);
  });

  it("fixes the colour by the id and ignores a colour outside the set", () => {
    const input = {
      ...base,
      id: "stable-id",
      email: "alex@example.com",
      mailboxName: null,
    };
    const [x] = getMailboxDisplays([{ ...input, mailboxColor: "#ff00ff" }]);
    const [y] = getMailboxDisplays([{ ...input, mailboxColor: null }]);
    expect(x.color).toBe(y.color);
    expect(MAILBOX_COLORS).toContain(x.color);
  });

  it("offers ten colours", () => {
    expect(MAILBOX_COLORS).toHaveLength(10);
  });
});

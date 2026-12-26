import { describe, expect, it } from "vitest";
import type { ParsedMessage } from "@/utils/types";
import { sentThreadFacts } from "./sent-thread-facts";

const me = "me@example.com";

function message(
  overrides: Partial<ParsedMessage> & {
    id: string;
    minute: number;
    from: string;
    to?: string;
    cc?: string;
    messageId?: string;
    inReplyTo?: string;
  },
): ParsedMessage {
  const { id, minute, from, to, cc, messageId, inReplyTo, ...rest } = overrides;
  const date = new Date(Date.UTC(2026, 11, 26, 12, minute)).toISOString();
  return {
    id,
    threadId: "thread",
    historyId: "",
    snippet: "",
    subject: "Hello",
    date,
    internalDate: String(Date.parse(date)),
    inline: [],
    labelIds: from === me ? ["SENT"] : ["INBOX"],
    headers: {
      from,
      to: to ?? me,
      cc,
      subject: "Hello",
      date,
      "message-id": messageId ?? `<${id}@example.com>`,
      "in-reply-to": inReplyTo,
    },
    ...rest,
  };
}

const sent = (id: string, minute: number, to: string, extra = {}) =>
  message({ id, minute, from: me, to, ...extra });
const facts = (messages: ParsedMessage[]) =>
  sentThreadFacts({ messages, userEmail: me });

describe("sentThreadFacts: replied", () => {
  it("counts a later normal message from a recipient", () => {
    const result = facts([
      sent("s1", 0, "ann@example.com"),
      message({
        id: "r1",
        minute: 5,
        from: "Ann <ann@example.com>",
        automatic: false,
        inReplyTo: "<s1@example.com>",
      }),
    ]);
    expect(result.get("s1")?.repliedAt).toBe("2026-12-26T12:05:00.000Z");
  });

  it("counts a reply from someone on Cc or Bcc too", () => {
    const result = facts(
      [
        sent("s1", 0, "ann@example.com", { headers: undefined }),
        message({
          id: "r1",
          minute: 5,
          from: "cc@example.com",
          automatic: false,
        }),
      ].map((m, i) =>
        i === 0 ? { ...m, headers: { ...m.headers, cc: "cc@example.com" } } : m,
      ),
    );
    expect(result.get("s1")?.repliedAt).toBeDefined();
  });

  it.each([
    ["an out-of-office answer", { automatic: true }],
    ["a message whose kind is not known", { automatic: undefined }],
  ])("does not count %s", (_name, extra) => {
    const result = facts([
      sent("s1", 0, "ann@example.com"),
      message({ id: "r1", minute: 5, from: "ann@example.com", ...extra }),
    ]);
    expect(result.has("s1")).toBe(false);
  });

  it("does not count someone who was not a recipient, or an earlier message, or the user", () => {
    const result = facts([
      message({
        id: "early",
        minute: -5,
        from: "ann@example.com",
        automatic: false,
      }),
      sent("s1", 0, "ann@example.com"),
      message({
        id: "r1",
        minute: 5,
        from: "stranger@example.com",
        automatic: false,
      }),
      sent("s2", 6, "ann@example.com"),
    ]);
    expect(result.size).toBe(0);
  });

  it("gives an answer to the email its In-Reply-To names, with two recipients", () => {
    const result = facts([
      sent("s1", 0, "ann@example.com, bob@example.com"),
      sent("s2", 1, "ann@example.com"),
      message({
        id: "r1",
        minute: 5,
        from: "ann@example.com",
        automatic: false,
        inReplyTo: "<s1@example.com>",
      }),
    ]);
    expect(result.get("s1")?.repliedAt).toBeDefined();
    expect(result.has("s2")).toBe(false);
  });

  it("without In-Reply-To belongs to the newest earlier email to that person", () => {
    const result = facts([
      sent("s1", 0, "ann@example.com"),
      sent("s2", 1, "bob@example.com"),
      sent("s3", 2, "ann@example.com"),
      message({
        id: "r1",
        minute: 5,
        from: "ann@example.com",
        automatic: false,
      }),
    ]);
    expect(result.get("s3")?.repliedAt).toBeDefined();
    expect(result.has("s1")).toBe(false);
    expect(result.has("s2")).toBe(false);
  });

  it("does not give an answer to someone else's message to the user's email", () => {
    const result = facts([
      sent("s1", 0, "ann@example.com, bob@example.com"),
      message({
        id: "b1",
        minute: 3,
        from: "bob@example.com",
        automatic: false,
        inReplyTo: "<s1@example.com>",
      }),
      message({
        id: "a1",
        minute: 6,
        from: "ann@example.com",
        automatic: false,
        inReplyTo: "<b1@example.com>",
      }),
    ]);
    expect(result.get("s1")?.repliedAt).toBe("2026-12-26T12:03:00.000Z");
  });

  it("keeps the first answer's time", () => {
    const result = facts([
      sent("s1", 0, "ann@example.com"),
      message({
        id: "r1",
        minute: 5,
        from: "ann@example.com",
        automatic: false,
      }),
      message({
        id: "r2",
        minute: 9,
        from: "ann@example.com",
        automatic: false,
      }),
    ]);
    expect(result.get("s1")?.repliedAt).toBe("2026-12-26T12:05:00.000Z");
  });
});

describe("sentThreadFacts: not delivered", () => {
  const notice = (extra: object) =>
    message({
      id: "n1",
      minute: 2,
      from: "mailer-daemon@googlemail.com",
      deliveryFailed: true,
      automatic: true,
      ...extra,
    });

  it("goes to the email its In-Reply-To names", () => {
    const result = facts([
      sent("s1", 0, "ann@example.com"),
      sent("s2", 1, "bob@example.com"),
      notice({ inReplyTo: "<s1@example.com>" }),
    ]);
    expect(result.get("s1")?.notDeliveredAt).toBe("2026-12-26T12:02:00.000Z");
    expect(result.has("s2")).toBe(false);
  });

  it("without In-Reply-To needs exactly one earlier sent email", () => {
    expect(
      facts([sent("s1", 0, "ann@example.com"), notice({})]).get("s1")
        ?.notDeliveredAt,
    ).toBeDefined();
    expect(
      facts([
        sent("s1", 0, "ann@example.com"),
        sent("s2", 1, "bob@example.com"),
        notice({}),
      ]).size,
    ).toBe(0);
  });

  it("ignores a notice naming an email that is not in the conversation", () => {
    expect(
      facts([
        sent("s1", 0, "ann@example.com"),
        notice({ inReplyTo: "<other@example.com>" }),
      ]).size,
    ).toBe(0);
  });

  it("is not a notice when the failure is not known, and is never also a reply", () => {
    const result = facts([
      sent("s1", 0, "mailer-daemon@googlemail.com"),
      notice({ inReplyTo: "<s1@example.com>", automatic: false }),
    ]);
    expect(result.get("s1")?.repliedAt).toBeUndefined();
    expect(result.get("s1")?.notDeliveredAt).toBeDefined();
    expect(
      facts([
        sent("s1", 0, "ann@example.com"),
        notice({ deliveryFailed: undefined }),
      ]).size,
    ).toBe(0);
  });

  it("shows both for one email with two recipients, one of whom answered", () => {
    const result = facts([
      sent("s1", 0, "ann@example.com, bob@example.com"),
      notice({ inReplyTo: "<s1@example.com>" }),
      message({
        id: "r1",
        minute: 6,
        from: "bob@example.com",
        automatic: false,
        inReplyTo: "<s1@example.com>",
      }),
    ]);
    expect(result.get("s1")).toEqual({
      notDeliveredAt: "2026-12-26T12:02:00.000Z",
      notDeliveredToSome: {},
      repliedAt: "2026-12-26T12:06:00.000Z",
    });
  });

  describe("with several recipients", () => {
    const both = "ann@example.com, bob@example.com";
    const run = (body: string) =>
      facts([
        sent("s1", 0, both),
        notice({ inReplyTo: "<s1@example.com>", textPlain: body }),
      ]).get("s1");

    it("names the one recipient the notice names", () => {
      expect(run("Delivery to Bob@Example.com failed")).toMatchObject({
        notDeliveredToSome: { address: "bob@example.com" },
      });
    });

    it("does not name an address that is not one of the email's recipients", () => {
      expect(run("Delivery to stranger@example.com failed")).toMatchObject({
        notDeliveredToSome: {},
      });
      expect(run("Delivery to stranger@example.com failed")).not.toHaveProperty(
        "notDeliveredToSome.address",
      );
    });

    it("stands for the whole email when the notice's own list names every recipient", () => {
      const result = facts([
        sent("s1", 0, both),
        notice({
          inReplyTo: "<s1@example.com>",
          headers: {
            ...message({ id: "x", minute: 2, from: "d@example.com" }).headers,
            "in-reply-to": "<s1@example.com>",
            "x-failed-recipients": "ann@example.com, bob@example.com",
          },
        }),
      ]).get("s1");
      expect(result).not.toHaveProperty("notDeliveredToSome");
    });

    it("does not take free text that names everyone as proof, it may quote the headers", () => {
      expect(run("To: ann@example.com, bob@example.com")).toMatchObject({
        notDeliveredToSome: {},
      });
    });

    it("matches whole addresses only", () => {
      expect(run("Delivery to joann@example.com failed")).toMatchObject({
        notDeliveredToSome: {},
      });
      expect(run("Delivery to joann@example.com failed")).not.toHaveProperty(
        "notDeliveredToSome.address",
      );
      expect(run("Delivery to <ann@example.com>. failed")).toMatchObject({
        notDeliveredToSome: { address: "ann@example.com" },
      });
    });

    it("adds up the notices of several recipients", () => {
      const result = facts([
        sent("s1", 0, "ann@example.com, bob@example.com, cy@example.com"),
        notice({ inReplyTo: "<s1@example.com>", textPlain: "ann@example.com" }),
        {
          ...notice({
            inReplyTo: "<s1@example.com>",
            textPlain: "bob@example.com",
          }),
          id: "n2",
        },
      ]).get("s1");
      expect(result).toMatchObject({ notDeliveredToSome: {} });
      expect(result).not.toHaveProperty("notDeliveredToSome.address");
    });
  });

  it("stands for the whole email with one recipient, named or not", () => {
    expect(
      facts([
        sent("s1", 0, "ann@example.com"),
        notice({ inReplyTo: "<s1@example.com>" }),
      ]).get("s1"),
    ).not.toHaveProperty("notDeliveredToSome");
  });
});

describe("sentThreadFacts: mail sent to oneself", () => {
  it("does not count the copy in the inbox as a second sent email", () => {
    const result = facts([
      sent("s1", 0, me),
      message({
        id: "copy",
        minute: 0,
        from: me,
        to: me,
        messageId: "<s1@example.com>",
        labelIds: ["INBOX"],
        automatic: false,
      }),
      message({
        id: "n1",
        minute: 2,
        from: "mailer-daemon@googlemail.com",
        deliveryFailed: true,
        automatic: true,
      }),
    ]);
    expect(result.get("s1")?.notDeliveredAt).toBeDefined();
    expect(result.has("copy")).toBe(false);
  });

  it("does not count the copy as an answer, even from another own address", () => {
    const result = facts([
      sent("s1", 0, "ann@example.com, alias@example.com"),
      message({
        id: "copy",
        minute: 1,
        from: "alias@example.com",
        automatic: false,
        messageId: "<s1@example.com>",
      }),
    ]);
    expect(result.has("s1")).toBe(false);
  });

  it("does not count an address of the person's own as an answer", () => {
    const input = [
      sent("s1", 0, "ann@example.com, alias@example.com"),
      message({
        id: "r1",
        minute: 5,
        from: "alias@example.com",
        automatic: false,
      }),
    ];
    expect(facts(input).get("s1")?.repliedAt).toBeDefined();
    expect(
      sentThreadFacts({
        messages: input,
        userEmail: me,
        ownAddresses: ["Alias@Example.com"],
      }).has("s1"),
    ).toBe(false);
  });
});

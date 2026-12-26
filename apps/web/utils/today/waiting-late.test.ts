import { beforeEach, describe, expect, it, vi } from "vitest";
import prisma from "@/utils/__mocks__/prisma";
import { createTestLogger } from "@/__tests__/helpers";
import { loadWaitingThreads } from "@/utils/today/waiting";

vi.mock("@/utils/prisma");

const getThread = vi.fn();
vi.mock("@/utils/email/provider", () => ({
  createEmailProvider: vi.fn(async () => ({ getThread })),
}));

const account = { id: "box-a", email: "a@example.com", provider: "google" };
type Tracked = { threadId: string; sentAt: Date; messageId?: string };
let stored: Tracked[] = [];
const threads = new Map<string, unknown>();

function message(
  id: string,
  at: Date,
  options: {
    own?: boolean;
    headers?: Record<string, string>;
    from?: string;
    subject?: string;
  } = {},
) {
  const own = options.own ?? true;
  return {
    id,
    snippet: "words",
    subject: options.subject ?? "Plan",
    internalDate: String(at.getTime()),
    date: at.toISOString(),
    labelIds: own ? ["SENT"] : ["INBOX"],
    headers: {
      from: options.from ?? (own ? "a@example.com" : "Sam <sam@example.com>"),
      to: own ? "Sam Example <sam@example.com>" : "a@example.com",
      subject: options.subject ?? "Plan",
      date: at.toISOString(),
      ...options.headers,
    },
  };
}

function addThread(id: string, sentAt: Date, extra: unknown[] = []) {
  stored.push({ threadId: id, sentAt, messageId: `${id}-m` });
  threads.set(id, {
    id,
    snippet: "words",
    messages: [message(`${id}-m`, sentAt), ...extra],
  });
}

function load(now: string, timeZone?: string, accounts = [account]) {
  return loadWaitingThreads({
    accounts,
    now: new Date(now),
    timeZone,
    logger: createTestLogger(),
  });
}

const day = 86_400_000;

describe("late waiting emails", () => {
  beforeEach(() => {
    stored = [];
    threads.clear();
    getThread.mockReset();
    getThread.mockImplementation(async (id: string) => threads.get(id));
    prisma.threadTracker.findMany.mockImplementation((async (args: {
      where: { sentAt: { gte: Date; lt?: Date } };
      take: number;
    }) =>
      stored
        .filter(
          (item) =>
            item.sentAt >= args.where.sentAt.gte &&
            (!args.where.sentAt.lt || item.sentAt < args.where.sentAt.lt),
        )
        .sort((a, b) => b.sentAt.getTime() - a.sentAt.getTime())
        .slice(0, args.take)
        .map((item) => ({
          messageId: `${item.threadId}-m`,
          ...item,
        }))) as never);
  });

  it("shows a late email first, even under twelve fresh ones", async () => {
    const now = new Date("2026-12-26T10:00:00Z");
    addThread("old", new Date(now.getTime() - 9 * day));
    for (let i = 0; i < 12; i++)
      addThread(`fresh${i}`, new Date(now.getTime() - (i + 1) * 60_000));
    const { rows } = await load(now.toISOString());
    expect(rows).toHaveLength(5);
    expect(rows[0]).toMatchObject({ threadId: "old", lateDays: 9 });
    expect(rows.slice(1).every((row) => row.lateDays === null)).toBe(true);
    expect(rows[1].threadId).toBe("fresh0");
  });

  it("puts late rows first, newest of them first", async () => {
    const now = new Date("2026-12-26T10:00:00Z");
    addThread("late-older", new Date(now.getTime() - 12 * day));
    addThread("late-newer", new Date(now.getTime() - 5 * day));
    addThread("fresh", new Date(now.getTime() - 3_600_000));
    const { rows } = await load(now.toISOString());
    expect(rows.map((row) => row.threadId)).toEqual([
      "late-newer",
      "late-older",
      "fresh",
    ]);
  });

  it("asks twice per mailbox and never beyond 30 days", async () => {
    await load("2026-12-26T10:00:00Z");
    expect(prisma.threadTracker.findMany).toHaveBeenCalledTimes(2);
    const ranges = prisma.threadTracker.findMany.mock.calls.map(
      ([call]) => call?.where?.sentAt as { gte: Date; lt?: Date },
    );
    const lateQuery = ranges.find((range) => range.lt);
    const recentQuery = ranges.find((range) => !range.lt);
    expect(Date.parse("2026-12-26T10:00:00Z") - lateQuery!.gte.getTime()).toBe(
      30 * day,
    );
    expect(recentQuery!.gte).toEqual(lateQuery!.lt);
  });

  it("leaves a 31 day old email out", async () => {
    const now = new Date("2026-12-26T10:00:00Z");
    addThread("ancient", new Date(now.getTime() - 31 * day));
    const { rows } = await load(now.toISOString());
    expect(rows).toEqual([]);
  });

  it("reads a conversation that is both late and recent only once", async () => {
    const now = new Date("2026-12-26T10:00:00Z");
    addThread("once", new Date(now.getTime() - 5 * day));
    stored.push({ threadId: "once", sentAt: new Date(now.getTime() - 1000) });
    await load(now.toISOString());
    expect(getThread).toHaveBeenCalledTimes(1);
  });

  describe("calendar days", () => {
    const cases: Array<[string, string, string, string, boolean, boolean]> = [
      // zone, now, monday 23:59 local (as UTC), tuesday 00:01 local (as UTC)
      [
        "UTC",
        "2026-12-24T10:00:00Z",
        "2026-12-21T23:59:00Z",
        "2026-12-22T00:01:00Z",
        true,
        false,
      ],
      [
        "America/New_York",
        "2026-12-24T10:00:00Z",
        "2026-12-22T04:59:00Z",
        "2026-12-22T05:01:00Z",
        true,
        false,
      ],
      [
        "Asia/Tokyo",
        "2026-12-24T10:00:00Z",
        "2026-12-21T14:59:00Z",
        "2026-12-21T15:01:00Z",
        true,
        false,
      ],
      // Clocks go forward on Sunday 8 March: 72 hours would be wrong here.
      [
        "America/New_York",
        "2026-03-10T16:00:00Z",
        "2026-03-08T04:59:00Z",
        "2026-03-08T05:01:00Z",
        true,
        false,
      ],
    ];
    it.each(
      cases,
    )("%s, seen at %s", async (zone, now, before, after, lateBefore, lateAfter) => {
      addThread("before", new Date(before));
      addThread("after", new Date(after));
      const { rows } = await load(now, zone);
      const late = (id: string) =>
        rows.find((row) => row.threadId === id)?.lateDays !== null;
      expect(late("before")).toBe(lateBefore);
      expect(late("after")).toBe(lateAfter);
    });

    it("counts the days on the person's calendar", async () => {
      addThread("t", new Date("2026-12-21T23:59:00Z"));
      const { rows } = await load("2026-12-25T00:30:00Z", "UTC");
      expect(rows[0].lateDays).toBe(4);
    });

    it("an email from Monday 17:00 is late on Thursday morning", async () => {
      addThread("t", new Date("2026-12-21T17:00:00Z"));
      const { rows } = await load("2026-12-24T05:00:00Z", "UTC");
      expect(rows[0].lateDays).toBe(3);
    });
  });

  describe("across the end of a month", () => {
    it.each([
      ["2026-12-31T22:00:00Z", "2027-01-03T08:00:00Z", 3],
      ["2027-01-31T22:00:00Z", "2027-02-03T08:00:00Z", 3],
      ["2027-02-28T22:00:00Z", "2027-03-03T08:00:00Z", 3],
      ["2026-11-30T09:00:00Z", "2026-12-01T09:00:00Z", null],
    ])("from %s to %s the number of days is %s", async (sent, now, days) => {
      addThread("t", new Date(sent));
      const { rows } = await load(now, "UTC");
      expect(rows[0].lateDays).toBe(days);
    });
  });

  describe("what the conversation says", () => {
    const now = new Date("2026-12-26T10:00:00Z");
    const sentAt = new Date(now.getTime() - 5 * day);
    const plusHours = (hours: number) =>
      new Date(sentAt.getTime() + hours * 3_600_000);
    const run = async (extra: unknown[]) => {
      addThread("t", sentAt, extra);
      return (await load(now.toISOString())).rows;
    };

    it("answered by someone else: no row", async () => {
      expect(await run([message("r", plusHours(2), { own: false })])).toEqual(
        [],
      );
    });

    it("the person's own newer message counts from that message", async () => {
      const rows = await run([message("m2", plusHours(48))]);
      expect(rows[0]).toMatchObject({ messageId: "m2", lateDays: 3 });
    });

    it("a promise from the other person is a normal row, never late", async () => {
      stored = [];
      stored.push({ threadId: "p", sentAt });
      threads.set("p", {
        id: "p",
        snippet: "",
        messages: [message("p-m", sentAt, { own: false })],
      });
      const { rows } = await load(now.toISOString());
      expect(rows[0]).toMatchObject({ name: "Sam", lateDays: null });
    });

    const notice = (
      headers: Record<string, string>,
      subject = "Undeliverable",
    ) =>
      message("f", plusHours(1), {
        own: false,
        from: "Mail Delivery <mailer-daemon@example.com>",
        subject,
        headers,
      });

    it("a failed notice naming the To recipient: no row", async () => {
      expect(
        await run([notice({ "x-failed-recipients": "SAM@example.com" })]),
      ).toEqual([]);
    });

    it("a failed notice in another language is told by its header", async () => {
      expect(
        await run([
          notice(
            { "x-failed-recipients": "sam@example.com" },
            "Zustellung fehlgeschlagen",
          ),
        ]),
      ).toEqual([]);
    });

    it("a failed notice for a copy recipient leaves the row", async () => {
      expect(
        (
          await run([
            notice({
              "x-failed-recipients": "kim@example.com",
            }),
          ])
        )[0].lateDays,
      ).toBe(5);
    });

    it("a notice from the mail system without the header is unclear: the wait goes on", async () => {
      expect((await run([notice({})]))[0].lateDays).toBe(5);
    });

    it("a notice with a German delay subject and no header: the wait goes on", async () => {
      expect(
        (await run([notice({}, "Zustellung verzögert")]))[0].lateDays,
      ).toBe(5);
    });

    it("a person's reply marked as bulk ends the wait", async () => {
      expect(
        await run([
          message("r", plusHours(2), {
            own: false,
            headers: { precedence: "bulk" },
          }),
        ]),
      ).toEqual([]);
    });

    it("an automatic answer is not an answer (Gmail headers)", async () => {
      const auto = message("o", plusHours(1), {
        own: false,
        headers: { "auto-submitted": "auto-replied" },
      });
      expect((await run([auto]))[0].lateDays).toBe(5);
    });

    it("an automatic answer is not an answer (Outlook headers)", async () => {
      const auto = message("o", plusHours(1), {
        own: false,
        headers: { precedence: "auto_reply", "x-autoreply": "yes" },
      });
      expect((await run([auto]))[0].lateDays).toBe(5);
    });

    it("a real answer after an automatic one is an answer", async () => {
      const auto = message("o", plusHours(1), {
        own: false,
        headers: { "auto-submitted": "auto-replied" },
      });
      expect(
        await run([auto, message("r", plusHours(5), { own: false })]),
      ).toEqual([]);
    });

    it("a tracked automatic answer falls back to the person's own newest mail", async () => {
      stored.push({ threadId: "x", sentAt: plusHours(1), messageId: "auto" });
      threads.set("x", {
        id: "x",
        snippet: "",
        messages: [
          message("x-m", sentAt),
          message("auto", plusHours(1), {
            own: false,
            headers: { "auto-submitted": "auto-generated" },
          }),
        ],
      });
      const { rows } = await load(now.toISOString());
      expect(rows[0]).toMatchObject({ threadId: "x", messageId: "x-m" });
    });

    it("an archived email stays", async () => {
      addThread("arch", sentAt);
      (
        threads.get("arch") as { messages: { labelIds: string[] }[] }
      ).messages[0].labelIds = ["SENT"];
      expect((await load(now.toISOString())).rows[0].threadId).toBe("arch");
    });

    it("a binned automatic or binned answer is left out", async () => {
      const binnedAnswer = message("b", plusHours(2), { own: false });
      binnedAnswer.labelIds = ["TRASH"];
      expect((await run([binnedAnswer]))[0].lateDays).toBe(5);
    });
  });
});

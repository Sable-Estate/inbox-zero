import { beforeEach, describe, expect, it, vi } from "vitest";
import prisma from "@/utils/__mocks__/prisma";
import { createTestLogger } from "@/__tests__/helpers";
import { loadWaitingThreads } from "@/utils/today/waiting";

vi.mock("@/utils/prisma");

const getThread = vi.fn();
vi.mock("@/utils/email/provider", () => ({
  createEmailProvider: vi.fn(async () => ({ getThread })),
}));

const NOW = new Date("2026-12-26T10:00:00Z");
const accounts = [
  { id: "box-a", email: "a@example.com", provider: "google" },
  { id: "box-b", email: "b@example.com", provider: "google" },
];

// A conversation's own mail is dated like its tracker.
const sentAtByThread = new Map<string, Date>();

function tracker(threadId: string, daysAgo: number, emailAccountId = "box-a") {
  sentAtByThread.set(threadId, new Date(NOW.getTime() - daysAgo * 86_400_000));
  return {
    threadId,
    messageId: `${threadId}-m`,
    emailAccountId,
    sentAt: new Date(NOW.getTime() - daysAgo * 86_400_000),
  };
}

function thread(id: string, subject: string) {
  const sentAt = sentAtByThread.get(id) ?? new Date("2026-12-20T09:00:00Z");
  return {
    id,
    snippet: "first words",
    messages: [
      {
        id: `${id}-m`,
        date: sentAt.toISOString(),
        internalDate: String(sentAt.getTime()),
        snippet: "first words",
        subject,
        labelIds: ["SENT"],
        headers: {
          from: "a@example.com",
          to: "Sam Example <sam@example.com>",
          subject,
          date: sentAt.toISOString(),
        },
      },
    ],
  };
}

describe("waiting on others", () => {
  beforeEach(() => {
    getThread.mockReset();
    getThread.mockImplementation(async (id: string) =>
      thread(id, `Subject ${id}`),
    );
  });

  it("asks only for open, awaiting, newest, within 30 days", async () => {
    prisma.threadTracker.findMany.mockResolvedValue([]);
    await loadWaitingThreads({
      accounts,
      now: NOW,
      logger: createTestLogger(),
    });
    const call = prisma.threadTracker.findMany.mock.calls[0][0];
    expect(call?.where).toMatchObject({
      emailAccountId: "box-a",
      type: "AWAITING",
      resolved: false,
    });
    const gte = (call?.where?.sentAt as { gte: Date }).gte;
    expect(NOW.getTime() - gte.getTime()).toBe(30 * 86_400_000);
    expect(call?.orderBy).toEqual({ sentAt: "desc" });
  });

  it("waiting: archived shown, answered gone, deleted left out, 31 days old left out", async () => {
    // The database does the answered / 31 days filtering; what it returns is shown.
    prisma.threadTracker.findMany.mockImplementation((async (args: {
      where: { emailAccountId: string };
    }) =>
      args.where.emailAccountId === "box-a"
        ? [tracker("archived", 2), tracker("deleted", 1), tracker("fresh", 0.5)]
        : []) as never);
    getThread.mockImplementation(async (id: string) => {
      if (id === "deleted") throw new Error("Requested entity was not found.");
      return thread(id, `Subject ${id}`);
    });

    const { rows, failedAccountIds } = await loadWaitingThreads({
      accounts,
      now: NOW,
      logger: createTestLogger(),
    });

    expect(rows.map((row) => row.threadId)).toEqual(["fresh", "archived"]);
    expect(rows[0]).toMatchObject({
      emailAccountId: "box-a",
      name: "Sam Example",
      subject: "Subject fresh",
    });
    expect(failedAccountIds).toEqual([]);
  });

  it("names who we wait on when the tracked mail came from them", async () => {
    prisma.threadTracker.findMany.mockImplementation((async (args: {
      where: { emailAccountId: string };
    }) =>
      args.where.emailAccountId === "box-a"
        ? [tracker("promise", 1)]
        : []) as never);
    getThread.mockImplementation(async (id: string) => {
      const base = thread(id, "Promise");
      base.messages[0].headers.from = "Pat Promiser <pat@example.com>";
      base.messages[0].headers.to = "a@example.com";
      base.messages[0].labelIds = ["INBOX"];
      return base;
    });
    const { rows } = await loadWaitingThreads({
      accounts,
      now: NOW,
      logger: createTestLogger(),
    });
    expect(rows[0].name).toBe("Pat Promiser");
  });

  it("a read that fails for another reason than deletion is not an empty list", async () => {
    prisma.threadTracker.findMany.mockImplementation((async (args: {
      where: { emailAccountId: string };
    }) =>
      args.where.emailAccountId === "box-a"
        ? [tracker("t1", 1)]
        : []) as never);
    getThread.mockRejectedValue(new Error("Rate limit exceeded"));
    const { rows, failedAccountIds } = await loadWaitingThreads({
      accounts,
      now: NOW,
      logger: createTestLogger(),
    });
    expect(rows).toEqual([]);
    expect(failedAccountIds).toEqual(["box-a"]);
  });

  it("a thread moved to Trash is left out like a deleted one", async () => {
    prisma.threadTracker.findMany.mockImplementation((async (args: {
      where: { emailAccountId: string };
    }) =>
      args.where.emailAccountId === "box-a"
        ? [tracker("binned", 1), tracker("live", 2)]
        : []) as never);
    getThread.mockImplementation(async (id: string) => {
      const base = thread(id, id);
      if (id === "binned") base.messages[0].labelIds = ["TRASH"];
      return base;
    });
    const { rows } = await loadWaitingThreads({
      accounts,
      now: NOW,
      logger: createTestLogger(),
    });
    expect(rows.map((row) => row.threadId)).toEqual(["live"]);
  });

  it("a mail sent from an alias still names the recipient", async () => {
    prisma.threadTracker.findMany.mockImplementation((async (args: {
      where: { emailAccountId: string };
    }) =>
      args.where.emailAccountId === "box-a"
        ? [tracker("alias", 1)]
        : []) as never);
    getThread.mockImplementation(async (id: string) => {
      const base = thread(id, id);
      base.messages[0].headers.from = "sales@alias.example.com";
      base.messages[0].labelIds = ["SENT"];
      return base;
    });
    const { rows } = await loadWaitingThreads({
      accounts,
      now: NOW,
      logger: createTestLogger(),
    });
    expect(rows[0].name).toBe("Sam Example");
  });

  it("keeps five rows, late first then newest first across mailboxes, one per thread", async () => {
    prisma.threadTracker.findMany.mockImplementation((async (args: {
      where: { emailAccountId: string };
    }) =>
      args.where.emailAccountId === "box-a"
        ? [tracker("a1", 1), tracker("a2", 3), tracker("a3", 5)]
        : [
            tracker("b1", 2, "box-b"),
            tracker("b2", 4, "box-b"),
            tracker("b3", 6, "box-b"),
          ]) as never);
    const { rows } = await loadWaitingThreads({
      accounts,
      now: NOW,
      logger: createTestLogger(),
    });
    expect(rows.map((row) => row.threadId)).toEqual([
      "a2",
      "b2",
      "a3",
      "b3",
      "a1",
    ]);
  });

  it("names a mailbox that fails and still shows the other", async () => {
    prisma.threadTracker.findMany.mockImplementation((async (args: {
      where: { emailAccountId: string };
    }) => {
      if (args.where.emailAccountId === "box-a") throw new Error("down");
      return [tracker("b1", 1, "box-b")];
    }) as never);
    const { rows, failedAccountIds } = await loadWaitingThreads({
      accounts,
      now: NOW,
      logger: createTestLogger(),
    });
    expect(rows.map((row) => row.threadId)).toEqual(["b1"]);
    expect(failedAccountIds).toEqual(["box-a"]);
  });
});

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createTestLogger } from "@/__tests__/helpers";
import prisma from "@/utils/__mocks__/prisma";
import { loadWaitingThreads } from "@/utils/today/waiting";

vi.mock("@/utils/prisma");

const getThread = vi.hoisted(() => vi.fn());
vi.mock("@/utils/email/provider", () => ({
  createEmailProvider: vi.fn(async ({ emailAccountId }) => ({
    getThread: (id: string) => getThread(emailAccountId, id),
  })),
}));

const accounts = Array.from({ length: 8 }, (_, i) => ({
  id: `box-${i + 1}`,
  email: `box${i + 1}@example.com`,
  provider: "google",
}));
const now = new Date("2026-12-26T09:00:00Z");

const binned = (id: string) => ({
  id,
  snippet: "",
  messages: [{ id: "m", labelIds: ["TRASH"], headers: { from: "", to: "" } }],
});
const live = (id: string) => ({
  id,
  snippet: "s",
  messages: [
    {
      id: "m",
      labelIds: ["SENT"],
      subject: "Subject",
      date: "2026-12-25T10:00:00Z",
      headers: { from: "box@example.com", to: "pat@example.com" },
    },
  ],
});

describe("waiting reads", () => {
  beforeEach(() => {
    getThread.mockReset();
    prisma.threadTracker.findMany.mockImplementation((async (args: {
      where: { emailAccountId: string };
    }) => {
      const box = args.where.emailAccountId;
      // box-1 holds the twelve newest of all.
      const base = box === "box-1" ? 0 : 10_000_000;
      return Array.from({ length: 12 }, (_, i) => ({
        threadId: `${box}-w${i}`,
        messageId: "m",
        sentAt: new Date(now.getTime() - base - (i + 1) * 60_000),
      }));
    }) as never);
  });
  afterEach(() => vi.useRealTimers());

  it("reads the newest thread of every mailbox before a second of any", async () => {
    getThread.mockImplementation(async (_box: string, id: string) =>
      binned(id),
    );
    await loadWaitingThreads({ accounts, now, logger: createTestLogger() });
    const firstEight = getThread.mock.calls
      .slice(0, 8)
      .map(([box]) => box as string);
    expect(new Set(firstEight).size).toBe(8);
  });

  it("says what the limit left unread instead of 'waiting on no one'", async () => {
    getThread.mockImplementation(async (_box: string, id: string) =>
      binned(id),
    );
    const result = await loadWaitingThreads({
      accounts,
      now,
      logger: createTestLogger(),
    });
    expect(result.rows).toEqual([]);
    expect(result.unchecked).toBeGreaterThan(0);
  });

  it("is complete when everything was read", async () => {
    getThread.mockImplementation(async (_box: string, id: string) => live(id));
    const result = await loadWaitingThreads({
      accounts: accounts.slice(0, 1),
      now,
      logger: createTestLogger(),
    });
    expect(result.rows).toHaveLength(5);
    expect(result.unchecked).toBe(0);
  });

  it("gives a slow mailbox 8 seconds, then shows the others", async () => {
    vi.useFakeTimers();
    getThread.mockImplementation((box: string, id: string) =>
      box === "box-2"
        ? new Promise(() => undefined)
        : Promise.resolve(live(id)),
    );
    const pending = loadWaitingThreads({
      accounts: accounts.slice(0, 3),
      now,
      logger: createTestLogger(),
    });
    await vi.advanceTimersByTimeAsync(8000);
    const result = await pending;
    expect(result.failedAccountIds).toContain("box-2");
    expect(result.rows.length).toBeGreaterThan(0);
  });
});

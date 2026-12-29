import { describe, expect, it, vi } from "vitest";
import {
  endSnooze,
  endSnoozeWithUndo,
  loadSnoozedUntil,
} from "./snoozed-until";

function json(body: unknown, ok = true) {
  return { ok, status: ok ? 200 : 500, json: async () => body } as Response;
}

describe("loadSnoozedUntil", () => {
  it("keys times by mailbox when mailboxes are joined and says which one failed", async () => {
    const fetchImpl = vi.fn(async (_url: string, init?: RequestInit) => {
      const account = (init?.headers as Record<string, string>)[
        "X-Email-Account-ID"
      ];
      if (account === "b") return json({}, false);
      return json({
        threads: [{ threadId: "t1", scheduledFor: "2026-12-26T09:00:00.000Z" }],
      });
    }) as unknown as typeof fetch;

    const { until, failedAccountIds } = await loadSnoozedUntil({
      accountIds: ["a", "b"],
      joined: true,
      fetchImpl,
    });
    expect(until.get("a:t1")?.toISOString()).toBe("2026-12-26T09:00:00.000Z");
    expect(failedAccountIds).toEqual(["b"]);
  });

  it("uses the thread id alone for one mailbox", async () => {
    const fetchImpl = vi.fn(async () =>
      json({
        threads: [{ threadId: "t1", scheduledFor: "2026-12-26T09:00:00.000Z" }],
      }),
    ) as unknown as typeof fetch;
    const { until } = await loadSnoozedUntil({
      accountIds: ["a"],
      joined: false,
      fetchImpl,
    });
    expect([...until.keys()]).toEqual(["t1"]);
  });
});

describe("endSnooze", () => {
  it("sends the DELETE to the row's own mailbox", async () => {
    const fetchImpl = vi.fn(async () => json({})) as unknown as typeof fetch;
    await endSnooze({ accountId: "b", threadId: "t9", fetchImpl });
    expect(fetchImpl).toHaveBeenCalledWith(
      "/api/user/snoozed-threads",
      expect.objectContaining({
        method: "DELETE",
        headers: expect.objectContaining({ "X-Email-Account-ID": "b" }),
        body: JSON.stringify({ threadIds: ["t9"] }),
      }),
    );
  });
});

describe("endSnoozeWithUndo", () => {
  const now = new Date("2026-12-25T10:00:00.000Z");
  const until = new Date("2026-12-26T09:00:00.000Z");

  it("ends the snooze, and its undo snoozes again for the same time in the same mailbox", async () => {
    const fetchImpl = vi.fn(async () => json({})) as unknown as typeof fetch;
    const result = await endSnoozeWithUndo({
      accountId: "b",
      threadId: "t9",
      until,
      now: () => now,
      fetchImpl,
    });
    expect(result.undo).toBeTypeOf("function");
    await result.undo?.();
    expect(fetchImpl).toHaveBeenLastCalledWith(
      "/api/user/snoozed-threads",
      expect.objectContaining({
        method: "POST",
        headers: expect.objectContaining({ "X-Email-Account-ID": "b" }),
        body: JSON.stringify({
          threadIds: ["t9"],
          snoozedUntil: until.toISOString(),
        }),
      }),
    );
  });

  it("has no undo when the time has already passed", async () => {
    const fetchImpl = vi.fn(async () => json({})) as unknown as typeof fetch;
    const result = await endSnoozeWithUndo({
      accountId: "b",
      threadId: "t9",
      until: new Date("2026-12-24T09:00:00.000Z"),
      now: () => now,
      fetchImpl,
    });
    expect(result.undo).toBeUndefined();
  });

  it("does not undo once the time has passed meanwhile", async () => {
    let clock = now;
    const fetchImpl = vi.fn(async () => json({})) as unknown as typeof fetch;
    const result = await endSnoozeWithUndo({
      accountId: "b",
      threadId: "t9",
      until,
      now: () => clock,
      fetchImpl,
    });
    clock = new Date("2026-12-26T09:00:01.000Z");
    expect(await result.undo?.()).toBe(false);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });
});

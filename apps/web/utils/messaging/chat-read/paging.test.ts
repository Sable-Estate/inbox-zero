import { describe, expect, it } from "vitest";
import {
  callWithBackoff,
  ChatReadDeadline,
  ChatReadLeaseLost,
  ChatReadRateLimited,
} from "./paging";

describe("callWithBackoff and the lease", () => {
  it("a wait of 300 seconds is slept in steps of a minute, renewing before each step and each attempt", async () => {
    let now = 0;
    const events: string[] = [];
    let first = true;
    await callWithBackoff(
      async () => {
        if (first) {
          first = false;
          throw new ChatReadRateLimited(300);
        }
        return "ok";
      },
      {
        label: "test",
        now: () => now,
        sleep: async (ms) => {
          now += ms;
          events.push(`sleep:${ms}`);
        },
        keepAlive: async () => {
          events.push(`keep@${now}`);
        },
      },
    );
    const sleeps = events.filter((event) => event.startsWith("sleep"));
    expect(sleeps).toEqual(new Array(5).fill("sleep:60000"));
    const renewals = events
      .filter((event) => event.startsWith("keep"))
      .map((event) => Number(event.slice(5)));
    for (let i = 1; i < renewals.length; i++) {
      expect(renewals[i] - renewals[i - 1]).toBeLessThanOrEqual(60_000);
    }
  });

  it("a lost lease stops before the next attempt", async () => {
    let attempts = 0;
    await expect(
      callWithBackoff(
        async () => {
          attempts += 1;
          return "ok";
        },
        {
          label: "test",
          keepAlive: async () => {
            throw new ChatReadLeaseLost();
          },
        },
      ),
    ).rejects.toBeInstanceOf(ChatReadLeaseLost);
    expect(attempts).toBe(0);
  });

  it("a wait that would pass the deadline stops the read instead", async () => {
    await expect(
      callWithBackoff(
        async () => {
          throw new ChatReadRateLimited(300);
        },
        {
          label: "test",
          now: () => 0,
          deadlineAt: 100_000,
          sleep: async () => {},
        },
      ),
    ).rejects.toBeInstanceOf(ChatReadDeadline);
  });
});

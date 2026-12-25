import { beforeEach, describe, expect, it, vi } from "vitest";

const prismaMock = vi.hoisted(() => ({ current: null as unknown }));

vi.mock("@/utils/prisma", () => ({
  get default() {
    return prismaMock.current;
  },
}));

import {
  createMemoryChatReadPrisma,
  type MemoryChatReadPrisma,
} from "@/__tests__/helpers/memory-chat-read-prisma";
import {
  releaseChatReadLease,
  takeChatReadLease,
  waitForChatReadLease,
} from "./lease";

const T0 = Date.UTC(2026, 11, 26, 10, 0, 0);
const MINUTE = 60_000;

describe("chat read lease", () => {
  let db: MemoryChatReadPrisma;
  beforeEach(() => {
    db = createMemoryChatReadPrisma({
      chatReadConnection: [{ id: "c1", provider: "SLACK", isConnected: true }],
    });
    prismaMock.current = db;
  });

  it("gives the lease to one of two runs that ask together", async () => {
    const results = await Promise.all([
      takeChatReadLease({ connectionId: "c1", owner: "a", now: T0 }),
      takeChatReadLease({ connectionId: "c1", owner: "b", now: T0 }),
    ]);
    expect(results.filter(Boolean)).toHaveLength(1);
  });

  it("lets the holder renew and keeps others out until it ends", async () => {
    expect(
      await takeChatReadLease({ connectionId: "c1", owner: "a", now: T0 }),
    ).toBe(true);
    expect(
      await takeChatReadLease({
        connectionId: "c1",
        owner: "a",
        now: T0 + 4 * MINUTE,
      }),
    ).toBe(true);
    // renewed at +4 min, so +8 min is still inside the 5 minutes
    expect(
      await takeChatReadLease({
        connectionId: "c1",
        owner: "b",
        now: T0 + 8 * MINUTE,
      }),
    ).toBe(false);
  });

  it("is free again within 5 minutes after a crash", async () => {
    await takeChatReadLease({ connectionId: "c1", owner: "a", now: T0 });
    expect(
      await takeChatReadLease({
        connectionId: "c1",
        owner: "b",
        now: T0 + 4 * MINUTE,
      }),
    ).toBe(false);
    expect(
      await takeChatReadLease({
        connectionId: "c1",
        owner: "b",
        now: T0 + 5 * MINUTE + 1,
      }),
    ).toBe(true);
  });

  it("is free at once after release, and release by a non-holder does nothing", async () => {
    await takeChatReadLease({ connectionId: "c1", owner: "a", now: T0 });
    await releaseChatReadLease({ connectionId: "c1", owner: "b" });
    expect(
      await takeChatReadLease({ connectionId: "c1", owner: "b", now: T0 }),
    ).toBe(false);
    await releaseChatReadLease({ connectionId: "c1", owner: "a" });
    expect(
      await takeChatReadLease({ connectionId: "c1", owner: "b", now: T0 }),
    ).toBe(true);
  });

  it("starts a scheduled run at most once in the interval", async () => {
    const start = (now: number) =>
      takeChatReadLease({
        connectionId: "c1",
        owner: "cron",
        now,
        minIntervalMs: 15 * MINUTE,
      });
    expect(await start(T0)).toBe(true);
    await releaseChatReadLease({ connectionId: "c1", owner: "cron" });
    expect(await start(T0 + 10 * MINUTE)).toBe(false);
    expect(await start(T0 + 16 * MINUTE)).toBe(true);
  });

  it("a person's Sync waits for the running read instead of failing", async () => {
    await takeChatReadLease({ connectionId: "c1", owner: "cron", now: T0 });
    let clock = T0;
    const sleep = vi.fn(async (ms: number) => {
      clock += ms;
      if (clock >= T0 + 10_000) {
        await releaseChatReadLease({ connectionId: "c1", owner: "cron" });
      }
    });
    const got = await waitForChatReadLease({
      connectionId: "c1",
      owner: "button",
      now: () => clock,
      sleep,
    });
    expect(got).toBe(true);
    expect(sleep).toHaveBeenCalled();
  });
});

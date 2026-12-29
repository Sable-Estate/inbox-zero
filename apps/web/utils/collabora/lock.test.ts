import { beforeEach, describe, expect, it, vi } from "vitest";
import { createMemoryRedis } from "@/utils/__mocks__/memory-redis";

const memory = vi.hoisted(() => ({ current: null as unknown }));
vi.mock("@/utils/redis", () => ({
  get redis() {
    return memory.current;
  },
}));

import { getLock, refreshLock, takeLock, releaseLock, swapLock } from "./lock";

describe("wopi lock", () => {
  beforeEach(() => {
    memory.current = createMemoryRedis();
  });

  it("gives two sessions on one file the same lock", async () => {
    expect(await takeLock("ref", "lock-a")).toEqual({ ok: true });
    expect(await takeLock("ref", "lock-a")).toEqual({ ok: true });
    expect(await takeLock("ref", "lock-b")).toEqual({
      ok: false,
      current: "lock-a",
    });
    expect(await getLock("ref")).toBe("lock-a");
  });

  it("refreshes and releases only with the matching lock", async () => {
    await takeLock("ref", "lock-a");
    expect(await refreshLock("ref", "lock-b")).toEqual({
      ok: false,
      current: "lock-a",
    });
    expect(await refreshLock("ref", "lock-a")).toEqual({ ok: true });
    expect(await releaseLock("ref", "lock-b")).toEqual({
      ok: false,
      current: "lock-a",
    });
    expect(await releaseLock("ref", "lock-a")).toEqual({ ok: true });
    expect(await getLock("ref")).toBeNull();
    expect(await releaseLock("ref", "lock-a")).toEqual({
      ok: false,
      current: "",
    });
  });

  it("swaps a lock for a new one", async () => {
    await takeLock("ref", "lock-a");
    expect(await swapLock("ref", "lock-x", "lock-b")).toEqual({
      ok: false,
      current: "lock-a",
    });
    expect(await swapLock("ref", "lock-a", "lock-b")).toEqual({ ok: true });
    expect(await getLock("ref")).toBe("lock-b");
  });
});

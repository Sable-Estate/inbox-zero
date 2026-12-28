import { afterEach, describe, expect, it, vi } from "vitest";
import { createPendingTimers } from "@/__tests__/helpers/pending-timers";

let timers = createPendingTimers();

afterEach(() => {
  timers.clearAll();
  timers.stop();
  timers = createPendingTimers();
});

describe("the check after the last test of a file", () => {
  it("fails and names a timer the last test leaves behind", async () => {
    timers.startTest();
    setTimeout(() => {}, 700);
    timers.endTest();

    await expect(timers.checkAfterLastTest()).rejects.toThrow(
      /timer set here[\s\S]*pending-timers\.test\.ts/,
    );
  });

  it("fails and names a timer still waiting when it gives up", async () => {
    const callback = vi.fn();
    timers.startTest();
    setTimeout(callback, 60_000);
    timers.endTest();

    await expect(timers.checkAfterLastTest({ timeout: 100 })).rejects.toThrow(
      /pending:[\s\S]*pending-timers\.test\.ts/,
    );
    expect(callback).not.toHaveBeenCalled();
  });

  it("passes when the last test cleans up its timers", async () => {
    const callback = vi.fn();
    timers.startTest();
    setTimeout(callback, 700);
    timers.clearAll();
    timers.endTest();

    await expect(timers.checkAfterLastTest()).resolves.toBeUndefined();
    await timers.settle(800);
    expect(callback).not.toHaveBeenCalled();
  });
});

describe("the start of a test", () => {
  it("stops the timers the test before left, so they cannot run late", async () => {
    const callback = vi.fn();
    timers.startTest();
    setTimeout(callback, 50);
    timers.endTest();
    timers.startTest();

    await timers.settle(150);
    expect(callback).not.toHaveBeenCalled();
    expect(timers.lateCalls).toBe(0);
  });
});

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createUndo } from "./undo";

describe("undo", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("takes the last action back once", async () => {
    const undo = createUndo(8000);
    const revert = vi.fn();
    undo.offer({ label: "Archived", revert });
    expect(undo.state()).toEqual({
      label: "Archived",
      busy: false,
      failed: false,
    });
    expect(await undo.undo()).toBe(true);
    expect(await undo.undo()).toBe(false);
    expect(revert).toHaveBeenCalledTimes(1);
    expect(undo.state()).toBeNull();
  });

  it("offers only the newest action", async () => {
    const undo = createUndo();
    const first = vi.fn();
    const second = vi.fn();
    undo.offer({ label: "A", revert: first });
    undo.offer({ label: "B", revert: second });
    await undo.undo();
    expect(first).not.toHaveBeenCalled();
    expect(second).toHaveBeenCalled();
  });

  it("ends the offer after the window", async () => {
    const undo = createUndo(8000);
    const revert = vi.fn();
    undo.offer({ label: "Deleted", revert });
    vi.advanceTimersByTime(8001);
    expect(undo.state()).toBeNull();
    expect(await undo.undo()).toBe(false);
    expect(revert).not.toHaveBeenCalled();
  });

  it("does not start a second revert while one runs", async () => {
    const undo = createUndo();
    let finish: () => void = () => undefined;
    const revert = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          finish = resolve;
        }),
    );
    undo.offer({ label: "Archived", revert });
    const first = undo.undo();
    expect(await undo.undo()).toBe(false);
    finish();
    await first;
    expect(revert).toHaveBeenCalledTimes(1);
  });

  it("keeps the offer when taking the action back fails, and says so", async () => {
    const undo = createUndo(8000);
    let works = false;
    const revert = vi.fn(async () => {
      if (!works) throw new Error("refused");
    });
    undo.offer({ label: "Deleted", revert });
    expect(await undo.undo()).toBe(false);
    expect(undo.state()).toEqual({
      label: "Deleted",
      busy: false,
      failed: true,
    });
    works = true;
    expect(await undo.undo()).toBe(true);
    expect(undo.state()).toBeNull();
  });

  it("does not end the offer while its action is being taken back", async () => {
    const undo = createUndo(8000);
    let finish: () => void = () => undefined;
    undo.offer({
      label: "Deleted",
      revert: () =>
        new Promise<void>((resolve) => {
          finish = resolve;
        }),
    });
    const running = undo.undo();
    vi.advanceTimersByTime(20_000);
    expect(undo.state()?.busy).toBe(true);
    finish();
    expect(await running).toBe(true);
    expect(undo.state()).toBeNull();
  });

  it("keeps a failed take-back visible past its window, and a late end does not remove a newer offer", async () => {
    const undo = createUndo(8000);
    let fail: (error: Error) => void = () => undefined;
    undo.offer({
      label: "Deleted",
      revert: () =>
        new Promise<void>((_, reject) => {
          fail = reject;
        }),
    });
    const running = undo.undo();
    vi.advanceTimersByTime(12_000);
    undo.offer({ label: "Archived", revert: vi.fn() });
    fail(new Error("refused"));
    expect(await running).toBe(false);
    expect(undo.state()).toEqual({
      label: "Archived",
      busy: false,
      failed: false,
    });
  });
});

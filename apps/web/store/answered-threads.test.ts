import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  clearAnsweredThreads,
  getAnsweredThreads,
  isAnsweredSince,
  markThreadAnswered,
  noteThreadsRead,
  unmarkThreadAnswered,
} from "@/store/answered-threads";

const PROVIDER_TIME = 1_766_700_000_000;

describe("answered threads", () => {
  beforeEach(() => clearAnsweredThreads());

  const isHidden = (newest: number) =>
    isAnsweredSince(getAnsweredThreads(), "box:t1", newest);

  it("hides a thread until something newer than the incoming time it knew arrives", () => {
    noteThreadsRead({}, [{ key: "box:t1", newestIncomingAt: PROVIDER_TIME }]);
    markThreadAnswered("box", "t1");
    expect(isHidden(PROVIDER_TIME)).toBe(true);
    expect(isHidden(PROVIDER_TIME + 1)).toBe(false);
  });

  it.each([
    10 * 60_000,
    -10 * 60_000,
  ])("does not look at the device clock (%i ms off)", (offset) => {
    vi.useFakeTimers();
    vi.setSystemTime(PROVIDER_TIME + offset);
    noteThreadsRead({}, [{ key: "box:t1", newestIncomingAt: PROVIDER_TIME }]);
    markThreadAnswered("box", "t1");
    // The other person writes back one minute later, by the provider's time.
    expect(isHidden(PROVIDER_TIME + 60_000)).toBe(false);
    expect(isHidden(PROVIDER_TIME - 60_000)).toBe(true);
    vi.useRealTimers();
  });

  it("hides a thread of unknown time until the next read", () => {
    markThreadAnswered("box", "t1");
    expect(isHidden(PROVIDER_TIME)).toBe(true);
    const read = {};
    noteThreadsRead(read, [{ key: "box:t1", newestIncomingAt: PROVIDER_TIME }]);
    expect(isHidden(PROVIDER_TIME)).toBe(false);
  });

  it("does not count the same read twice", () => {
    const read = {};
    noteThreadsRead(read, []);
    markThreadAnswered("box", "t1");
    noteThreadsRead(read, []);
    expect(isHidden(PROVIDER_TIME)).toBe(true);
  });

  it("knows nothing about a thread that was not answered", () => {
    expect(isAnsweredSince(getAnsweredThreads(), "box:other", 1)).toBe(false);
  });

  it("takes the mark away again", () => {
    noteThreadsRead({}, [{ key: "box:t1", newestIncomingAt: PROVIDER_TIME }]);
    markThreadAnswered("box", "t1");
    unmarkThreadAnswered("box", "t1");
    expect(isHidden(PROVIDER_TIME)).toBe(false);
  });

  it("forgets everything when the user is switched", () => {
    noteThreadsRead({}, [{ key: "box:t1", newestIncomingAt: PROVIDER_TIME }]);
    markThreadAnswered("box", "t1");
    clearAnsweredThreads();
    expect(isHidden(1)).toBe(false);
  });
});

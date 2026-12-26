import { beforeEach, describe, expect, it } from "vitest";
import {
  clearAnsweredThreads,
  getAnsweredThreads,
  isAnsweredSince,
  markThreadAnswered,
} from "@/store/answered-threads";

describe("answered threads", () => {
  beforeEach(() => clearAnsweredThreads());

  it("hides a thread while nothing newer than the answer has arrived", () => {
    markThreadAnswered("box", "t1", 1000);
    const answered = getAnsweredThreads();
    expect(isAnsweredSince(answered, "box:t1", 900)).toBe(true);
    expect(isAnsweredSince(answered, "box:t1", 1000)).toBe(true);
  });

  it("shows the thread again when a newer message arrives", () => {
    markThreadAnswered("box", "t1", 1000);
    expect(isAnsweredSince(getAnsweredThreads(), "box:t1", 1001)).toBe(false);
  });

  it("knows nothing about a thread that was not answered", () => {
    expect(isAnsweredSince(getAnsweredThreads(), "box:other", 1)).toBe(false);
  });

  it("keeps the latest answer time when a thread is answered twice", () => {
    markThreadAnswered("box", "t1", 2000);
    markThreadAnswered("box", "t1", 1500);
    expect(isAnsweredSince(getAnsweredThreads(), "box:t1", 1800)).toBe(true);
  });

  it("forgets everything when the user is switched", () => {
    markThreadAnswered("box", "t1", 1000);
    clearAnsweredThreads();
    expect(isAnsweredSince(getAnsweredThreads(), "box:t1", 1)).toBe(false);
  });
});

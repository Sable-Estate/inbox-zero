/** @vitest-environment jsdom */

import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useScheduledAnswerFailures } from "./use-scheduled-answer-failures";
import {
  clearAnsweredThreads,
  getAnsweredThreads,
  isWaitingHidden,
  markThreadAnswered,
} from "@/store/answered-threads";

const swr = vi.hoisted(() => ({
  data: undefined as unknown,
  keys: [] as unknown[],
}));
vi.mock("swr", () => ({
  default: (key: unknown) => {
    swr.keys.push(key);
    return { data: key ? swr.data : undefined };
  },
}));

const hidden = () => isWaitingHidden(getAnsweredThreads(), "box:t1");

describe("a scheduled answer that fails", () => {
  beforeEach(() => {
    clearAnsweredThreads();
    swr.keys = [];
    swr.data = undefined;
  });
  afterEach(cleanup);

  it("reads nothing while no scheduled answer is held", () => {
    renderHook(() => useScheduledAnswerFailures("box"));
    expect(swr.keys.every((key) => key === null)).toBe(true);
  });

  it.each([
    "FAILED",
    "BLOCKED_AUTH",
  ])("shows the conversation again on %s", (status) => {
    markThreadAnswered("box", "t1", { scheduled: true });
    swr.data = { scheduledEmails: [{ threadId: "t1", status }] };
    renderHook(() => useScheduledAnswerFailures("box"));
    expect(hidden()).toBe(false);
  });

  it("keeps it away while the send is pending", () => {
    markThreadAnswered("box", "t1", { scheduled: true });
    swr.data = { scheduledEmails: [{ threadId: "t1", status: "PENDING" }] };
    act(() => {
      renderHook(() => useScheduledAnswerFailures("box"));
    });
    expect(hidden()).toBe(true);
  });
});

// @vitest-environment jsdom

import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mockUseAssistantDraftMessageId = vi.fn();

vi.mock("@/hooks/useAssistantDraftMessageId", () => ({
  useAssistantDraftMessageId: (threadId: string | null) =>
    mockUseAssistantDraftMessageId(threadId),
}));

describe("useAssistantDraftStatus", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockUseAssistantDraftMessageId.mockReturnValue({
      data: undefined,
      error: undefined,
    });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("starts unresolved while the request hasn't answered yet", async () => {
    const { useAssistantDraftStatus } = await import(
      "./useAssistantDraftStatus"
    );
    const { result } = renderHook(() => useAssistantDraftStatus("thread-1"));

    expect(result.current).toEqual({ resolved: false });
  });

  it("resolves to the draft id once the request answers", async () => {
    mockUseAssistantDraftMessageId.mockReturnValue({
      data: { draftMessageId: "draft-1" },
      error: undefined,
    });
    const { useAssistantDraftStatus } = await import(
      "./useAssistantDraftStatus"
    );
    const { result } = renderHook(() => useAssistantDraftStatus("thread-1"));

    expect(result.current).toEqual({
      resolved: true,
      draftMessageId: "draft-1",
    });
  });

  it("resolves to no draft once the request errors", async () => {
    mockUseAssistantDraftMessageId.mockReturnValue({
      data: undefined,
      error: new Error("network error"),
    });
    const { useAssistantDraftStatus } = await import(
      "./useAssistantDraftStatus"
    );
    const { result } = renderHook(() => useAssistantDraftStatus("thread-1"));

    expect(result.current).toEqual({ resolved: true, draftMessageId: null });
  });

  it("falls back to no draft after three seconds without an answer", async () => {
    vi.useFakeTimers();
    const { useAssistantDraftStatus } = await import(
      "./useAssistantDraftStatus"
    );
    const { result } = renderHook(() => useAssistantDraftStatus("thread-1"));

    expect(result.current).toEqual({ resolved: false });
    act(() => {
      vi.advanceTimersByTime(3000);
    });
    expect(result.current).toEqual({ resolved: true, draftMessageId: null });
  });

  it("keeps the fallback answer even if the request later succeeds", async () => {
    vi.useFakeTimers();
    const { useAssistantDraftStatus } = await import(
      "./useAssistantDraftStatus"
    );
    const { result, rerender } = renderHook(() =>
      useAssistantDraftStatus("thread-1"),
    );

    act(() => {
      vi.advanceTimersByTime(3000);
    });
    expect(result.current).toEqual({ resolved: true, draftMessageId: null });

    mockUseAssistantDraftMessageId.mockReturnValue({
      data: { draftMessageId: "draft-1" },
      error: undefined,
    });
    rerender();

    expect(result.current).toEqual({ resolved: true, draftMessageId: null });
  });

  it("asks again, unresolved, once the thread changes", async () => {
    const { useAssistantDraftStatus } = await import(
      "./useAssistantDraftStatus"
    );
    mockUseAssistantDraftMessageId.mockReturnValue({
      data: { draftMessageId: "draft-1" },
      error: undefined,
    });
    const { result, rerender } = renderHook(
      ({ threadId }) => useAssistantDraftStatus(threadId),
      { initialProps: { threadId: "thread-1" } },
    );
    expect(result.current).toEqual({
      resolved: true,
      draftMessageId: "draft-1",
    });

    mockUseAssistantDraftMessageId.mockReturnValue({
      data: undefined,
      error: undefined,
    });
    rerender({ threadId: "thread-2" });

    expect(result.current).toEqual({ resolved: false });
  });
});

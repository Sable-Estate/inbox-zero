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

  it("follows a real answer that arrives after the three-second fallback already showed no draft", async () => {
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

    // The fallback was only ever a stand-in for a missing answer, not a
    // locked-in one: the real answer, however late, is still followed.
    expect(result.current).toEqual({
      resolved: true,
      draftMessageId: "draft-1",
    });
  });

  it("follows a new assistant draft that appears after a first 'no draft' answer", async () => {
    mockUseAssistantDraftMessageId.mockReturnValue({
      data: { draftMessageId: null },
      error: undefined,
    });
    const { useAssistantDraftStatus } = await import(
      "./useAssistantDraftStatus"
    );
    const { result, rerender } = renderHook(() =>
      useAssistantDraftStatus("thread-1"),
    );
    expect(result.current).toEqual({ resolved: true, draftMessageId: null });

    // The assistant drafts a reply to a later message on the same open
    // thread: the request now answers with a real draft id.
    mockUseAssistantDraftMessageId.mockReturnValue({
      data: { draftMessageId: "draft-2" },
      error: undefined,
    });
    rerender();

    expect(result.current).toEqual({
      resolved: true,
      draftMessageId: "draft-2",
    });
  });

  it("keeps the last good answer through a later refetch error (no flicker)", async () => {
    mockUseAssistantDraftMessageId.mockReturnValue({
      data: { draftMessageId: "draft-1" },
      error: undefined,
    });
    const { useAssistantDraftStatus } = await import(
      "./useAssistantDraftStatus"
    );
    const { result, rerender } = renderHook(() =>
      useAssistantDraftStatus("thread-1"),
    );
    expect(result.current).toEqual({
      resolved: true,
      draftMessageId: "draft-1",
    });

    // A background refetch fails; SWR-style hooks can report this with or
    // without still holding the last good `data`, so both are covered.
    mockUseAssistantDraftMessageId.mockReturnValue({
      data: undefined,
      error: new Error("network error"),
    });
    rerender();

    expect(result.current).toEqual({
      resolved: true,
      draftMessageId: "draft-1",
    });
  });

  it("thread changed after the first thread timed out: never uses the old thread's timeout or answer, not even for one render", async () => {
    vi.useFakeTimers();
    const { useAssistantDraftStatus } = await import(
      "./useAssistantDraftStatus"
    );
    const { result, rerender } = renderHook(
      ({ threadId }) => useAssistantDraftStatus(threadId),
      { initialProps: { threadId: "thread-1" } },
    );
    expect(result.current).toEqual({ resolved: false });

    act(() => {
      vi.advanceTimersByTime(3000);
    });
    expect(result.current).toEqual({ resolved: true, draftMessageId: null });

    // thread-2 has not been asked about for three seconds -- it must not
    // inherit thread-1's already-elapsed timeout or its "no draft" answer.
    rerender({ threadId: "thread-2" });
    expect(result.current).toEqual({ resolved: false });

    // thread-2 genuinely times out on its own, three seconds after it
    // started asking, not reusing any of thread-1's elapsed time.
    act(() => {
      vi.advanceTimersByTime(2999);
    });
    expect(result.current).toEqual({ resolved: false });
    act(() => {
      vi.advanceTimersByTime(1);
    });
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

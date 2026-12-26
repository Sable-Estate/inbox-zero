/** @vitest-environment jsdom */

import type { ReactNode } from "react";
import { act, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SWRConfig } from "swr";
import {
  useMailboxRetry,
  useUnansweredChats,
  useMeetings,
} from "./use-today-data";

const flag = vi.hoisted(() => ({ on: false }));
vi.mock("@/hooks/useFeatureFlags", () => ({
  useChatReadEnabled: () => flag.on,
}));

const fetcher = vi.fn(async () => ({
  rows: [],
  total: 0,
  failedAccountIds: [],
}));
const wrapper = ({ children }: { children: ReactNode }) => (
  <SWRConfig value={{ provider: () => new Map(), fetcher }}>
    {children}
  </SWRConfig>
);

describe("Today data", () => {
  beforeEach(() => fetcher.mockClear());

  it("chats off: no chat rows, no call", async () => {
    flag.on = false;
    const { result } = renderHook(() => useUnansweredChats(), { wrapper });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(fetcher).not.toHaveBeenCalled();
    expect(result.current.data).toBeUndefined();
  });

  it("chats on: one call", async () => {
    flag.on = true;
    renderHook(() => useUnansweredChats(), { wrapper });
    await waitFor(() => expect(fetcher).toHaveBeenCalledTimes(1));
  });

  it("asks for the device's day, at most 8 days, in one call", async () => {
    const now = new Date(2026, 11, 25, 9, 0);
    renderHook(() => useMeetings(now), { wrapper });
    await waitFor(() => expect(fetcher).toHaveBeenCalledTimes(1));
    const url = new URL(
      `http://x${(fetcher.mock.calls[0] as unknown as string[])[0]}`,
    );
    const span =
      new Date(url.searchParams.get("end")!).getTime() -
      new Date(url.searchParams.get("start")!).getTime();
    expect(span).toBeLessThanOrEqual(8 * 86_400_000);
    expect(new Date(url.searchParams.get("start")!).getHours()).toBe(0);
  });

  describe("Try again", () => {
    afterEach(() => {
      vi.useRealTimers();
      vi.unstubAllGlobals();
    });

    it("gives up after 15 seconds on a read that never answers, and works again", async () => {
      vi.useFakeTimers();
      const never = vi.fn(() => new Promise<Response>(() => {}));
      vi.stubGlobal("fetch", never);
      const mutate = vi.fn();
      const { result } = renderHook(() =>
        useMailboxRetry<{ n: number }>({
          mutate,
          url: "/api/x",
          merge: (old) => old,
        }),
      );

      let first: Promise<void> | undefined;
      act(() => {
        first = result.current.retry("box-a");
      });
      expect(result.current.busy).toEqual(["box-a"]);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(14_999);
      });
      expect(result.current.busy).toEqual(["box-a"]);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1);
        await first;
      });
      expect(result.current.busy).toEqual([]);
      expect(mutate).not.toHaveBeenCalled();

      await act(async () => {
        const second = result.current.retry("box-a");
        await vi.advanceTimersByTimeAsync(15_000);
        await second;
      });
      expect(never).toHaveBeenCalledTimes(2);
    });
  });
});

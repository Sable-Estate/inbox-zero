/** @vitest-environment jsdom */

import type { ReactNode } from "react";
import { renderHook, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { SWRConfig } from "swr";
import { useUnansweredChats, useMeetings } from "./use-today-data";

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
});

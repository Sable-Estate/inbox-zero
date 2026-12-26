// @vitest-environment jsdom
import { act, renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import useSWR, { SWRConfig } from "swr";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  clearAnsweredThreads,
  getAnsweredThreads,
  isAnsweredSince,
  markThreadAnswered,
  noteThreadsRead,
} from "@/store/answered-threads";
import { useScheduledEmailActions } from "./useScheduledEmailActions";

vi.mock("@/components/Toast", () => ({ toastError: vi.fn() }));

describe("useScheduledEmailActions", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("sends a repeated action once while the first is out, but lets another action on the row run", async () => {
    let finishCancel: () => void = () => {};
    const fetch = vi.fn((url: string) =>
      url.endsWith("/reminder")
        ? Promise.resolve(Response.json({ success: true }))
        : new Promise<Response>((resolve) => {
            finishCancel = () => resolve(Response.json({ success: true }));
          }),
    );
    vi.stubGlobal("fetch", fetch);
    const { result } = renderHook(() => useScheduledEmailActions("account-1"), {
      wrapper,
    });

    await act(async () => {
      const first = result.current.cancelSend("scheduled-1");
      const repeat = result.current.cancelSend("scheduled-1");
      await result.current.cancelReminder("scheduled-1");
      await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(2));
      finishCancel();
      await Promise.all([first, repeat]);
    });

    expect(fetch.mock.calls.map(([url, init]) => [url, init?.method])).toEqual([
      ["/api/user/scheduled-emails/scheduled-1", "DELETE"],
      ["/api/user/scheduled-emails/scheduled-1/reminder", "DELETE"],
    ]);
  });

  // A change made just before a reload or a closed tab must still arrive.
  it("keeps its request alive past the page unloading", async () => {
    const fetch = vi.fn(() =>
      Promise.resolve(Response.json({ success: true })),
    );
    vi.stubGlobal("fetch", fetch);
    const { result } = renderHook(() => useScheduledEmailActions("account-1"), {
      wrapper,
    });

    await act(() => result.current.retrySend("scheduled-1"));

    expect(fetch).toHaveBeenCalledWith(
      "/api/user/scheduled-emails/scheduled-1/retry",
      expect.objectContaining({ method: "POST", keepalive: true }),
    );
  });
});

describe("cancelling a reply that was to go out later", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("takes the answered mark of its thread away, and keeps it when the cancel fails", async () => {
    clearAnsweredThreads();
    const at = 1_766_700_000_000;
    noteThreadsRead({}, [{ key: "account-1:thread-1", newestIncomingAt: at }]);
    markThreadAnswered("account-1", "thread-1");
    const hidden = () =>
      isAnsweredSince(getAnsweredThreads(), "account-1:thread-1", at);
    const list = {
      scheduledEmails: [{ id: "scheduled-1", threadId: "thread-1" }],
    };
    const { result } = renderHook(
      () => {
        useSWR(["/api/user/scheduled-emails", "account-1"], () => list);
        return useScheduledEmailActions("account-1");
      },
      { wrapper },
    );
    await waitFor(() => expect(result.current).toBeTruthy());
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 10));
    });

    vi.stubGlobal(
      "fetch",
      vi.fn(() =>
        Promise.resolve(Response.json({ error: "no" }, { status: 500 })),
      ),
    );
    await act(() => result.current.cancelSend("scheduled-1"));
    expect(hidden()).toBe(true);

    vi.stubGlobal(
      "fetch",
      vi.fn(() => Promise.resolve(Response.json({ success: true }))),
    );
    await act(() => result.current.cancelSend("scheduled-1"));
    expect(hidden()).toBe(false);
  });
});

function wrapper({ children }: { children: ReactNode }) {
  return (
    <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0 }}>
      {children}
    </SWRConfig>
  );
}

import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/utils/redis", () => ({ redis: { eval: vi.fn() } }));

import { redis } from "@/utils/redis";
import { ChatReadDeadline } from "./paging";
import {
  resetSlackHistoryBudgetMemory,
  takeSlackHistoryCall,
} from "./slack-history-budget";

function clock() {
  let current = 1_000_000;
  return {
    now: () => current,
    sleep: async (ms: number) => {
      current += ms;
    },
  };
}

describe("takeSlackHistoryCall", () => {
  beforeEach(() => {
    vi.mocked(redis.eval).mockReset();
    vi.mocked(redis.eval).mockRejectedValue(new Error("no redis"));
    resetSlackHistoryBudgetMemory();
  });

  it("counts in memory without Redis: 30 scheduled calls a minute, then waits", async () => {
    const c = clock();
    const times: number[] = [];
    for (let i = 0; i < 31; i++) {
      await takeSlackHistoryCall({ workspaceId: "T1", background: true, ...c });
      times.push(c.now());
    }
    expect(times[29]).toBe(times[0]);
    expect(times[30] - times[0]).toBe(60_000);
  });

  it("leaves room for the Sync button: it goes on to 40 while scheduled reads wait", async () => {
    const c = clock();
    for (let i = 0; i < 30; i++) {
      await takeSlackHistoryCall({ workspaceId: "T1", background: true, ...c });
    }
    const start = c.now();
    for (let i = 0; i < 10; i++) {
      await takeSlackHistoryCall({
        workspaceId: "T1",
        background: false,
        ...c,
      });
    }
    expect(c.now()).toBe(start);
    await takeSlackHistoryCall({ workspaceId: "T1", background: false, ...c });
    expect(c.now()).toBeGreaterThan(start);
  });

  it("keeps workspaces apart", async () => {
    const c = clock();
    for (let i = 0; i < 30; i++) {
      await takeSlackHistoryCall({ workspaceId: "T1", background: true, ...c });
    }
    const start = c.now();
    await takeSlackHistoryCall({ workspaceId: "T2", background: true, ...c });
    expect(c.now()).toBe(start);
  });

  it("a scheduled read whose wait would pass its deadline stops instead", async () => {
    const c = clock();
    for (let i = 0; i < 30; i++) {
      await takeSlackHistoryCall({ workspaceId: "T1", background: true, ...c });
    }
    await expect(
      takeSlackHistoryCall({
        workspaceId: "T1",
        background: true,
        ...c,
        deadlineAt: c.now() + 10_000,
      }),
    ).rejects.toBeInstanceOf(ChatReadDeadline);
  });

  it("counts through one atomic Redis script shared by every process, and waits as it says", async () => {
    vi.mocked(redis.eval).mockResolvedValueOnce(2500).mockResolvedValueOnce(0);
    const c = clock();
    const start = c.now();
    await takeSlackHistoryCall({ workspaceId: "T9", background: false, ...c });
    expect(c.now() - start).toBe(2500);
    expect(redis.eval).toHaveBeenCalledTimes(2);
    const [script, keys, args] = vi.mocked(redis.eval).mock.calls[0];
    expect(script).toContain("ZCARD");
    expect(keys).toEqual(["chat-read-slack-history:T9"]);
    expect(args[0]).toBe("40");
  });
});

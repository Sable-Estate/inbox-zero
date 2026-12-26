import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const accounts = Array.from({ length: 8 }, (_, i) => ({
  id: `box-${i + 1}`,
  email: `box${i + 1}@example.com`,
  name: null,
  image: null,
  provider: "google",
}));
const asked = vi.hoisted(() => ({ limits: [] as number[] }));
const hung = vi.hoisted(() => ({ ids: ["box-3"] }));

vi.mock("@/utils/email/connected-accounts", () => ({
  getConnectedEmailAccounts: vi.fn(async () => accounts),
}));
vi.mock("@/utils/redis/thread-page-buffer", () => ({
  createPageBuffer: vi.fn(() => undefined),
}));
vi.mock("@/utils/email/provider", () => ({
  createEmailProvider: vi.fn(async ({ emailAccountId }) => ({
    name: "google",
    getLabels: async () => [],
    getThreadsWithQuery: ({ maxResults }: { maxResults: number }) => {
      asked.limits.push(maxResults);
      return hung.ids.includes(emailAccountId)
        ? new Promise(() => undefined)
        : Promise.resolve({ threads: [], nextPageToken: undefined });
    },
  })),
}));
vi.mock("@/utils/prisma", () => ({
  default: { executedRule: { findMany: vi.fn(async () => []) } },
}));
vi.mock("@/utils/middleware", async () => {
  const { createWithAuthTestMiddleware } = await vi.importActual<
    typeof import("@/__tests__/helpers")
  >("@/__tests__/helpers");
  return createWithAuthTestMiddleware();
});

import { GET } from "./route";

describe("GET /api/threads/all for Today", () => {
  beforeEach(() => {
    asked.limits = [];
    hung.ids = ["box-3"];
    vi.useFakeTimers();
  });
  afterEach(() => vi.useRealTimers());

  it("asks each of eight mailboxes for only its share, and gives a slow one 8 seconds", async () => {
    const pending = GET(
      new NextRequest(
        "http://localhost/api/threads/all?limit=5&isUnread=true&spread=2",
      ),
      {} as never,
    );
    await vi.advanceTimersByTimeAsync(8000);
    const body = await (await pending).json();
    expect(Math.max(...asked.limits)).toBe(3);
    expect(body.failedAccountIds).toEqual(["box-3"]);
  });

  it("asks all mailboxes at once: four slow ones do not hold the other four for 16 seconds", async () => {
    hung.ids = ["box-1", "box-2", "box-3", "box-4"];
    const pending = GET(
      new NextRequest(
        "http://localhost/api/threads/all?limit=5&isUnread=true&spread=2",
      ),
      {} as never,
    );
    await vi.advanceTimersByTimeAsync(1);
    expect(asked.limits).toHaveLength(8);
    await vi.advanceTimersByTimeAsync(8000);
    const body = await (await pending).json();
    expect(body.failedAccountIds).toHaveLength(4);
  });

  it("reads only the one mailbox asked for, with the share it had among all", async () => {
    hung.ids = [];
    const response = await GET(
      new NextRequest(
        "http://localhost/api/threads/all?limit=5&isUnread=true&spread=2&emailAccountId=box-5",
      ),
      {} as never,
    );
    expect(response.status).toBe(200);
    expect(asked.limits).toEqual([3]);
    const foreign = await GET(
      new NextRequest(
        "http://localhost/api/threads/all?limit=5&spread=2&emailAccountId=someone-else",
      ),
      {} as never,
    );
    expect(foreign.status).toBe(404);
  });
});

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
      return emailAccountId === "box-3"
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
});

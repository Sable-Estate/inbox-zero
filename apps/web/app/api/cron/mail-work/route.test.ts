import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const { runMailWorkMock } = vi.hoisted(() => ({
  runMailWorkMock: vi.fn(),
}));

vi.mock("@/env", () => ({ env: { CRON_SECRET: "cron-secret" } }));
vi.mock("@/utils/error", () => ({ captureException: vi.fn() }));
vi.mock("@/utils/mail-work/run", () => ({
  runMailWork: (...args: unknown[]) => runMailWorkMock(...args),
}));
vi.mock("@/utils/middleware", async () => {
  const { createWithErrorTestMiddleware } = await vi.importActual<
    typeof import("@/__tests__/helpers")
  >("@/__tests__/helpers");
  return createWithErrorTestMiddleware();
});

import { GET, POST } from "./route";

const URL = "http://localhost:3000/api/cron/mail-work";
const context = { params: Promise.resolve({}) };

describe("mail work cron route", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    runMailWorkMock.mockResolvedValue({ done: 0 });
  });

  it("rejects requests without the cron secret", async () => {
    expect((await GET(new NextRequest(URL), context)).status).toBe(401);
    const post = await POST(
      new NextRequest(URL, { method: "POST", body: JSON.stringify({}) }),
      context,
    );
    expect(post.status).toBe(401);
    expect(runMailWorkMock).not.toHaveBeenCalled();
  });

  it("runs one pass for GET with the bearer token", async () => {
    const response = await GET(
      new NextRequest(URL, {
        headers: { authorization: "Bearer cron-secret" },
      }),
      context,
    );
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ done: 0 });
    expect(runMailWorkMock).toHaveBeenCalledTimes(1);
  });

  it("runs one pass for POST with the cron secret in the body", async () => {
    const response = await POST(
      new NextRequest(URL, {
        method: "POST",
        body: JSON.stringify({ CRON_SECRET: "cron-secret" }),
      }),
      context,
    );
    expect(response.status).toBe(200);
    expect(runMailWorkMock).toHaveBeenCalledTimes(1);
  });
});

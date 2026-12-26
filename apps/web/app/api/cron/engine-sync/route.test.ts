import { beforeEach, describe, expect, it, vi } from "vitest";

const { runEngineSyncMock, runStoreFeedsMock } = vi.hoisted(() => ({
  runEngineSyncMock: vi.fn(),
  runStoreFeedsMock: vi.fn(),
}));

vi.mock("@/env", () => ({ env: { CRON_SECRET: "cron-secret" } }));
vi.mock("@/utils/error", () => ({ captureException: vi.fn() }));
vi.mock("@/utils/engine/run", () => ({
  runEngineSync: (...args: unknown[]) => runEngineSyncMock(...args),
}));
vi.mock("@/utils/engine/store-feeds/run", () => ({
  runStoreFeeds: (...args: unknown[]) => runStoreFeedsMock(...args),
}));
vi.mock("@/utils/middleware", async () => {
  const { createWithErrorTestMiddleware } = await vi.importActual<
    typeof import("@/__tests__/helpers")
  >("@/__tests__/helpers");
  return createWithErrorTestMiddleware();
});

import { NextRequest } from "next/server";
import { GET, POST } from "./route";

const URL = "http://localhost:3000/api/cron/engine-sync";
const context = { params: Promise.resolve({}) };
const callGet = (request: NextRequest) => GET(request, context);
const callPost = (request: NextRequest) => POST(request, context);

describe("engine sync cron route", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    runEngineSyncMock.mockResolvedValue({ engine: "off" });
    runStoreFeedsMock.mockResolvedValue({ engine: "off" });
  });

  it("rejects requests without the cron secret", async () => {
    expect((await callGet(new NextRequest(URL))).status).toBe(401);
    const postResponse = await callPost(
      new NextRequest(URL, { method: "POST", body: JSON.stringify({}) }),
    );
    expect(postResponse.status).toBe(401);
    expect(runEngineSyncMock).not.toHaveBeenCalled();
  });

  it("runs one pass for GET with the bearer token", async () => {
    const response = await callGet(
      new NextRequest(URL, {
        headers: { authorization: "Bearer cron-secret" },
      }),
    );
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ engine: "off" });
    expect(runEngineSyncMock).toHaveBeenCalledTimes(1);
    expect(runStoreFeedsMock).toHaveBeenCalledTimes(1);
    expect(runStoreFeedsMock.mock.invocationCallOrder[0]).toBeLessThan(
      runEngineSyncMock.mock.invocationCallOrder[0],
    );
  });

  it("a store feed crash does not stop the engine sync", async () => {
    runStoreFeedsMock.mockRejectedValue(new Error("made-up crash"));
    const response = await callGet(
      new NextRequest(URL, {
        headers: { authorization: "Bearer cron-secret" },
      }),
    );
    expect(response.status).toBe(200);
    expect(runEngineSyncMock).toHaveBeenCalledTimes(1);
  });

  it("runs one pass for POST with the cron secret in the body", async () => {
    const response = await callPost(
      new NextRequest(URL, {
        method: "POST",
        body: JSON.stringify({ CRON_SECRET: "cron-secret" }),
      }),
    );
    expect(response.status).toBe(200);
    expect(runEngineSyncMock).toHaveBeenCalledTimes(1);
  });
});

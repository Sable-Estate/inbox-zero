import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const { runWorkflowPassMock, getEngineConfigMock } = vi.hoisted(() => ({
  runWorkflowPassMock: vi.fn(),
  getEngineConfigMock: vi.fn(),
}));

vi.mock("@/env", () => ({ env: { CRON_SECRET: "cron-secret" } }));
vi.mock("@/utils/error", () => ({ captureException: vi.fn() }));
vi.mock("@/utils/engine/config", () => ({
  getEngineConfig: () => getEngineConfigMock(),
}));
vi.mock("@/utils/workflows/runner/pass", () => ({
  runWorkflowPass: (...args: unknown[]) => runWorkflowPassMock(...args),
}));
vi.mock("@/utils/middleware", async () => {
  const { createWithErrorTestMiddleware } = await vi.importActual<
    typeof import("@/__tests__/helpers")
  >("@/__tests__/helpers");
  return createWithErrorTestMiddleware();
});

import { GET, POST } from "./route";

const URL = "http://localhost:3000/api/cron/workflows";
const context = { params: Promise.resolve({}) };
const counts = { people: 2, started: 1, advanced: 3, failed: 0 };

const get = () =>
  GET(
    new NextRequest(URL, { headers: { authorization: "Bearer cron-secret" } }),
    context,
  );
const post = () =>
  POST(
    new NextRequest(URL, {
      method: "POST",
      body: JSON.stringify({ CRON_SECRET: "cron-secret" }),
    }),
    context,
  );

describe("workflows cron route", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    getEngineConfigMock.mockReturnValue({});
    runWorkflowPassMock.mockResolvedValue(counts);
  });

  it("rejects requests without the cron secret", async () => {
    expect((await GET(new NextRequest(URL), context)).status).toBe(401);
    const response = await POST(
      new NextRequest(URL, { method: "POST", body: JSON.stringify({}) }),
      context,
    );
    expect(response.status).toBe(401);
    expect(runWorkflowPassMock).not.toHaveBeenCalled();
  });

  it.each([
    ["GET", get],
    ["POST", post],
  ])("runs one pass and answers its counts for %s", async (_name, call) => {
    const response = await call();
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual(counts);
    expect(runWorkflowPassMock).toHaveBeenCalledTimes(1);
    expect(runWorkflowPassMock.mock.calls[0][0]).toHaveProperty("logger");
  });

  it.each([
    ["GET", get],
    ["POST", post],
  ])("does nothing when the engine is off for %s", async (_name, call) => {
    getEngineConfigMock.mockReturnValue(null);
    const response = await call();
    expect(response.status).toBe(200);
    expect(runWorkflowPassMock).not.toHaveBeenCalled();
  });

  it("answers 500 without the error text when the pass fails", async () => {
    runWorkflowPassMock.mockRejectedValue(new Error("secret detail"));
    const response = await get();
    expect(response.status).toBe(500);
    expect(JSON.stringify(await response.json())).not.toContain("secret");
  });
});

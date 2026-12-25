import { beforeEach, describe, expect, it, vi } from "vitest";

const { runEngineMailMock } = vi.hoisted(() => ({
  runEngineMailMock: vi.fn(),
}));

vi.mock("@/env", () => ({ env: { CRON_SECRET: "cron-secret" } }));
vi.mock("@/utils/error", () => ({ captureException: vi.fn() }));
vi.mock("@/utils/engine/mail/run", () => ({
  runEngineMail: (...args: unknown[]) => runEngineMailMock(...args),
}));
vi.mock("@/utils/middleware", async () => {
  const { createWithErrorTestMiddleware } = await vi.importActual<
    typeof import("@/__tests__/helpers")
  >("@/__tests__/helpers");
  return createWithErrorTestMiddleware();
});

import { GET, POST } from "./route";

const URL = "http://localhost:3000/api/cron/engine-mail";

describe("engine sync cron route", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    runEngineMailMock.mockResolvedValue({ engine: "off" });
  });

  it("rejects requests without the cron secret", async () => {
    expect((await GET(new Request(URL))).status).toBe(401);
    const post = await POST(
      new Request(URL, { method: "POST", body: JSON.stringify({}) }),
    );
    expect(post.status).toBe(401);
    expect(runEngineMailMock).not.toHaveBeenCalled();
  });

  it("runs one pass for GET with the bearer token", async () => {
    const response = await GET(
      new Request(URL, { headers: { authorization: "Bearer cron-secret" } }),
    );
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ engine: "off" });
    expect(runEngineMailMock).toHaveBeenCalledTimes(1);
  });

  it("runs one pass for POST with the cron secret in the body", async () => {
    const response = await POST(
      new Request(URL, {
        method: "POST",
        body: JSON.stringify({ CRON_SECRET: "cron-secret" }),
      }),
    );
    expect(response.status).toBe(200);
    expect(runEngineMailMock).toHaveBeenCalledTimes(1);
  });
});

import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const { runEngineMailMock, runProjectWorkerMock, order } = vi.hoisted(() => ({
  runEngineMailMock: vi.fn(),
  runProjectWorkerMock: vi.fn(),
  order: [] as string[],
}));

vi.mock("@/env", () => ({ env: { CRON_SECRET: "cron-secret" } }));
vi.mock("@/utils/error", () => ({ captureException: vi.fn() }));
vi.mock("@/utils/engine/mail/run", () => ({
  runEngineMail: (...args: unknown[]) => runEngineMailMock(...args),
}));
vi.mock("@/utils/projects/worker", () => ({
  runProjectWorker: (...args: unknown[]) => runProjectWorkerMock(...args),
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
    order.length = 0;
    runEngineMailMock.mockImplementation(async () => {
      order.push("mail");
      return { engine: "off" };
    });
    runProjectWorkerMock.mockImplementation(async () => {
      order.push("projects");
      return { engine: "off" };
    });
  });

  it("runs the project worker first, for at most 40 seconds, and then the mail reader", async () => {
    runProjectWorkerMock.mockImplementation(async () => {
      order.push("projects");
      return { engine: "on", advanced: 2, removed: 0, confirmed: 1 };
    });
    runEngineMailMock.mockImplementation(async () => {
      order.push("mail");
      return { engine: "on", mailboxes: 1 };
    });
    const response = await GET(
      new NextRequest(URL, {
        headers: { authorization: "Bearer cron-secret" },
      }),
      { params: Promise.resolve({}) },
    );
    expect(order).toEqual(["projects", "mail"]);
    expect(runProjectWorkerMock).toHaveBeenCalledWith({ budgetMs: 40_000 });
    await expect(response.json()).resolves.toMatchObject({
      mailboxes: 1,
      projects: { advanced: 2, confirmed: 1 },
    });
  });

  it("gives the mail reader what is left of the route's time when the worker ran long", async () => {
    let clock: { expired(): boolean } | undefined;
    runEngineMailMock.mockImplementation(async (_start, given) => {
      clock = given;
      return { engine: "on", mailboxes: 0 };
    });
    let ticks = 0;
    const now = vi
      .spyOn(Date, "now")
      .mockImplementation(() => 1_000_000 + ticks);
    runProjectWorkerMock.mockImplementation(async () => {
      ticks += 100_000;
      return { engine: "on", advanced: 0, removed: 0, confirmed: 0 };
    });
    await GET(
      new NextRequest(URL, {
        headers: { authorization: "Bearer cron-secret" },
      }),
      { params: Promise.resolve({}) },
    );
    // 300 - 20 margin - 100 spent = 180 seconds, less than the usual 200.
    ticks += 170_000;
    expect(clock?.expired()).toBe(false);
    ticks += 20_000;
    expect(clock?.expired()).toBe(true);
    now.mockRestore();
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

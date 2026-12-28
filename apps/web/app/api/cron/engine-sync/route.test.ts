import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const {
  runEngineSyncMock,
  runStoreFeedsMock,
  sendDueTagChangesMock,
  runAddressBooksMock,
  runRefSyncMock,
} = vi.hoisted(() => ({
  runEngineSyncMock: vi.fn(),
  runStoreFeedsMock: vi.fn(),
  sendDueTagChangesMock: vi.fn(),
  runAddressBooksMock: vi.fn(),
  runRefSyncMock: vi.fn(),
}));

vi.mock("@/env", () => ({ env: { CRON_SECRET: "cron-secret" } }));
vi.mock("@/utils/error", () => ({ captureException: vi.fn() }));
vi.mock("@/utils/engine/run", () => ({
  runEngineSync: (...args: unknown[]) => runEngineSyncMock(...args),
}));
vi.mock("@/utils/engine/address-books/run", () => ({
  runAddressBooks: (...args: unknown[]) => runAddressBooksMock(...args),
}));
vi.mock("@/utils/engine/address-books/signature-links", () => ({
  runSignatureLinks: vi.fn(),
}));
vi.mock("@/utils/engine/tags/changes", () => ({
  sendDueTagChanges: (...args: unknown[]) => sendDueTagChangesMock(...args),
}));
vi.mock("@/utils/engine/store-feeds/run", () => ({
  runStoreFeeds: (...args: unknown[]) => runStoreFeedsMock(...args),
}));
vi.mock("@/utils/refs/sync", () => ({
  runRefSync: (...args: unknown[]) => runRefSyncMock(...args),
}));
vi.mock("@/utils/middleware", async () => {
  const { createWithErrorTestMiddleware } = await vi.importActual<
    typeof import("@/__tests__/helpers")
  >("@/__tests__/helpers");
  return createWithErrorTestMiddleware();
});

import { GET, POST } from "./route";

const URL = "http://localhost:3000/api/cron/engine-sync";
const get = (request: Request) => GET(request as never, {} as never);
const post = (request: Request) => POST(request as never, {} as never);

describe("engine sync cron route", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    runEngineSyncMock.mockResolvedValue({ engine: "off" });
    runStoreFeedsMock.mockResolvedValue({ engine: "off" });
    sendDueTagChangesMock.mockResolvedValue({ people: 0 });
    runRefSyncMock.mockResolvedValue({ asked: 0, stored: 0, failed: 0 });
  });

  it("rejects requests without the cron secret", async () => {
    expect((await get(new Request(URL))).status).toBe(401);
    const response = await post(
      new Request(URL, { method: "POST", body: JSON.stringify({}) }),
    );
    expect(response.status).toBe(401);
    expect(runEngineSyncMock).not.toHaveBeenCalled();
  });

  it("runs one pass for GET with the bearer token", async () => {
    const response = await get(
      new Request(URL, { headers: { authorization: "Bearer cron-secret" } }),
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
    const response = await get(
      new Request(URL, { headers: { authorization: "Bearer cron-secret" } }),
    );
    expect(response.status).toBe(200);
    expect(runEngineSyncMock).toHaveBeenCalledTimes(1);
  });

  it("runs one pass for POST with the cron secret in the body", async () => {
    const response = await post(
      new Request(URL, {
        method: "POST",
        body: JSON.stringify({ CRON_SECRET: "cron-secret" }),
      }),
    );
    expect(response.status).toBe(200);
    expect(runEngineSyncMock).toHaveBeenCalledTimes(1);
  });

  it("sends waiting tag changes after the batches, and not when the engine is off", async () => {
    const headers = { authorization: "Bearer cron-secret" };
    await GET(new NextRequest(URL, { headers }), {} as never);
    expect(sendDueTagChangesMock).not.toHaveBeenCalled();

    runEngineSyncMock.mockResolvedValue({ engine: "on" });
    await GET(new NextRequest(URL, { headers }), {} as never);
    expect(sendDueTagChangesMock).toHaveBeenCalledTimes(1);
    expect(runEngineSyncMock.mock.invocationCallOrder[1]).toBeLessThan(
      sendDueTagChangesMock.mock.invocationCallOrder[0],
    );
  });

  it("a crash while sending tag changes does not fail the run", async () => {
    runEngineSyncMock.mockResolvedValue({ engine: "on" });
    sendDueTagChangesMock.mockRejectedValue(new Error("made-up crash"));
    const response = await GET(
      new NextRequest(URL, {
        headers: { authorization: "Bearer cron-secret" },
      }),
      {} as never,
    );
    expect(response.status).toBe(200);
  });

  it("address books come last and a crash there does not fail the run", async () => {
    runEngineSyncMock.mockResolvedValue({ engine: "on" });
    runAddressBooksMock.mockRejectedValue(new Error("made-up crash"));
    const response = await GET(
      new NextRequest(URL, {
        headers: { authorization: "Bearer cron-secret" },
      }),
      {} as never,
    );
    expect(response.status).toBe(200);
    expect(sendDueTagChangesMock.mock.invocationCallOrder[0]).toBeLessThan(
      runAddressBooksMock.mock.invocationCallOrder[0],
    );
    // the same clock goes to the sync and to the books
    expect(runEngineSyncMock.mock.calls.at(-1)?.[1]).toBe(
      runAddressBooksMock.mock.calls.at(-1)?.[0],
    );
  });

  it("asks for short ids after the present steps, on the same clock", async () => {
    runEngineSyncMock.mockResolvedValue({ engine: "on" });
    const response = await GET(
      new NextRequest(URL, {
        headers: { authorization: "Bearer cron-secret" },
      }),
      {} as never,
    );
    expect(response.status).toBe(200);
    expect(runRefSyncMock).toHaveBeenCalledTimes(1);
    expect(runAddressBooksMock.mock.invocationCallOrder[0]).toBeLessThan(
      runRefSyncMock.mock.invocationCallOrder[0],
    );
    expect(runRefSyncMock.mock.calls.at(-1)?.[0]).toBe(
      runEngineSyncMock.mock.calls.at(-1)?.[1],
    );
  });

  it("does not ask for short ids when the engine is off", async () => {
    await GET(
      new NextRequest(URL, {
        headers: { authorization: "Bearer cron-secret" },
      }),
      {} as never,
    );
    expect(runRefSyncMock).not.toHaveBeenCalled();
  });

  it("a crash while asking for short ids does not fail the run", async () => {
    runEngineSyncMock.mockResolvedValue({ engine: "on" });
    runRefSyncMock.mockRejectedValue(new Error("made-up crash"));
    const response = await GET(
      new NextRequest(URL, {
        headers: { authorization: "Bearer cron-secret" },
      }),
      {} as never,
    );
    expect(response.status).toBe(200);
  });
});

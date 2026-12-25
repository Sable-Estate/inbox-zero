import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { provisionMissingDrives } from "@/utils/mcp/drive-provisioning";
import { syncStorageForEmailAccount } from "@/utils/storage-ledger/run";

vi.mock("@/env", () => ({ env: { CRON_SECRET: "cron-secret" } }));
vi.mock("@/utils/error", () => ({ captureException: vi.fn() }));
vi.mock("@/utils/mcp/drive-provisioning", () => ({
  provisionMissingDrives: vi.fn(),
}));
vi.mock("@/utils/storage-ledger/run", () => ({
  syncStorageForEmailAccount: vi.fn(),
}));
vi.mock("@/utils/prisma", () => ({
  default: {
    driveConnection: {
      findMany: vi.fn(async () => [{ emailAccountId: "e1" }]),
    },
    storageConnection: { findMany: vi.fn(async () => []) },
    storageSyncState: {
      findMany: vi.fn(async () => []),
      groupBy: vi.fn(async () => []),
    },
  },
}));
vi.mock("@/utils/middleware", async () => {
  const { createWithErrorTestMiddleware } = await vi.importActual<
    typeof import("@/__tests__/helpers")
  >("@/__tests__/helpers");
  return createWithErrorTestMiddleware();
});

import { GET } from "./route";

const request = () =>
  new Request("http://localhost:3000/api/cron/storage-sync", {
    headers: { authorization: "Bearer cron-secret" },
  });

describe("storage sync drive sweep", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(syncStorageForEmailAccount).mockResolvedValue([]);
    vi.mocked(provisionMissingDrives).mockResolvedValue({
      attempted: 0,
      ready: 0,
      failed: 0,
    });
  });
  afterEach(() => vi.useRealTimers());

  it("refreshes storage before provisioning", async () => {
    const response = await GET(request());
    expect(response.status).toBe(200);
    expect(syncStorageForEmailAccount).toHaveBeenCalledBefore(
      vi.mocked(provisionMissingDrives),
    );
  });

  it("finishes when the drive service never answers", async () => {
    vi.useFakeTimers();
    vi.mocked(provisionMissingDrives).mockReturnValue(new Promise(() => {}));
    const responsePromise = GET(request());
    await vi.advanceTimersByTimeAsync(60_000);
    const response = await responsePromise;
    expect(response.status).toBe(200);
    expect(syncStorageForEmailAccount).toHaveBeenCalledTimes(1);
  });

  it("has exactly one storage-sync schedule", async () => {
    const { default: config } = await import("@/vercel.json");
    expect(
      config.crons.filter((cron) => cron.path === "/api/cron/storage-sync"),
    ).toHaveLength(1);
    expect(
      config.crons.some((cron) => cron.path === "/api/cron/chat-read-teams"),
    ).toBe(true);
  });
});

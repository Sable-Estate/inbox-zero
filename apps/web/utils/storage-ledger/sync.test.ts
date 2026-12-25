import { beforeEach, describe, expect, it, vi } from "vitest";
import { createScopedLogger } from "@/utils/logger";
import prisma from "@/utils/__mocks__/prisma";
import { syncStorageConnection } from "./sync";

vi.mock("@/utils/prisma");

const target = {
  driveConnectionId: null,
  emailAccountId: "account-1",
  source: "raven_drive" as const,
};

describe("syncStorageConnection", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    prisma.storageSyncState.upsert.mockResolvedValue({});
    prisma.storageSyncState.findUnique.mockResolvedValue({ cursor: null });
    prisma.storageSyncState.findFirst.mockResolvedValue({ id: "state-1" });
    prisma.storageSyncState.updateMany.mockResolvedValue({ count: 1 });
    prisma.storageFile.updateMany.mockResolvedValue({ count: 0 });
  });

  it("does not start a second scan while the connection lease is held", async () => {
    const firstRun = vi.fn().mockResolvedValue({ full: false, cursor: null });
    const secondRun = vi.fn();
    prisma.storageSyncState.updateMany
      .mockResolvedValueOnce({ count: 1 })
      .mockResolvedValueOnce({ count: 1 })
      .mockResolvedValueOnce({ count: 1 })
      .mockResolvedValueOnce({ count: 0 });

    await syncStorageConnection({
      target,
      run: firstRun,
      logger: createScopedLogger("test"),
    });
    const second = await syncStorageConnection({
      target,
      run: secondRun,
      logger: createScopedLogger("test"),
    });

    expect(second).toEqual({ status: "skipped" });
    expect(secondRun).not.toHaveBeenCalled();
  });

  it("only deletes files not seen since the older scan started", async () => {
    const run = vi.fn(async (_cursor, writePage) => {
      await writePage({ upserts: [], deletedIds: [] });
      return { full: true, cursor: null };
    });

    await syncStorageConnection({
      target,
      run,
      logger: createScopedLogger("test"),
    });

    expect(prisma.storageFile.updateMany).toHaveBeenCalledWith({
      where: {
        connectionKey: "raven:account-1",
        deletedAt: null,
        lastSeenAt: { lt: expect.any(Date) },
      },
      data: { deletedAt: expect.any(Date) },
    });
  });
});

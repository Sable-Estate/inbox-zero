import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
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
    prisma.storageSyncState.createMany.mockResolvedValue({ count: 1 });
    prisma.storageSyncState.findUnique.mockResolvedValue({
      cursor: null,
    } as never);
    prisma.storageSyncState.findFirst.mockResolvedValue({
      id: "state-1",
    } as never);
    prisma.storageSyncState.updateMany.mockResolvedValue({ count: 1 });
    prisma.storageSyncState.update.mockResolvedValue({} as never);
    prisma.storageFile.updateMany.mockResolvedValue({ count: 0 });
  });

  describe("a failing run", () => {
    afterEach(() => vi.restoreAllMocks());

    it("logs and stores a foreign error by its name and code only", async () => {
      const lines: string[] = [];
      for (const level of ["log", "error", "warn", "info"] as const) {
        vi.spyOn(console, level).mockImplementation((...args) => {
          lines.push(args.map((arg) => JSON.stringify(arg) ?? "").join(" "));
        });
      }
      const failure = Object.assign(
        new Error("Could not read Secret Plan.pdf for sp-a@example.invalid"),
        { code: "ECONNRESET" },
      );
      failure.stack = `Error: ${failure.message}\n    at made-up`;

      const outcome = await syncStorageConnection({
        target,
        run: async () => {
          throw failure;
        },
        logger: createScopedLogger("test"),
      });

      expect(outcome).toEqual({ status: "error" });
      const stored = JSON.stringify(
        prisma.storageSyncState.updateMany.mock.calls,
      );
      expect(stored).toContain("ECONNRESET");
      expect(lines.length).toBeGreaterThan(0);
      for (const text of [lines.join("\n"), stored]) {
        expect(text).not.toMatch(/Secret Plan|example\.invalid/);
      }
    });
  });

  it("does not start a second scan while the first is blocked", async () => {
    const first = deferred<{ full: boolean; cursor: null }>();
    const firstRun = vi.fn().mockReturnValue(first.promise);
    const secondRun = vi.fn();
    prisma.storageSyncState.updateMany
      .mockResolvedValueOnce({ count: 1 })
      .mockResolvedValueOnce({ count: 0 });

    const firstSync = syncStorageConnection({
      target,
      run: firstRun,
      logger: createScopedLogger("test"),
    });
    await vi.waitFor(() => expect(firstRun).toHaveBeenCalled());
    const second = await syncStorageConnection({
      target,
      run: secondRun,
      logger: createScopedLogger("test"),
    });

    expect(second).toEqual({ status: "skipped" });
    expect(secondRun).not.toHaveBeenCalled();
    first.resolve({ full: false, cursor: null });
    await expect(firstSync).resolves.toEqual({ status: "synced", files: 0 });
  });

  it("renews the lease while a long scan is still working", async () => {
    vi.useFakeTimers();
    const running = deferred<{ full: boolean; cursor: null }>();
    const sync = syncStorageConnection({
      target,
      run: () => running.promise,
      logger: createScopedLogger("test"),
    });

    await vi.advanceTimersByTimeAsync(16 * 60 * 1000);

    expect(prisma.storageSyncState.updateMany).toHaveBeenCalledWith({
      where: {
        connectionKey: "raven:account-1",
        leaseToken: expect.any(String),
      },
      data: { leaseExpiresAt: expect.any(Date) },
    });
    running.resolve({ full: false, cursor: null });
    await sync;
    vi.useRealTimers();
  });

  it("writes no page data after losing its lease", async () => {
    prisma.storageSyncState.findFirst.mockResolvedValue(null);
    const run = vi.fn(async (_cursor, writePage) => {
      await writePage({ upserts: [ledgerEntry], deletedIds: ["deleted-file"] });
      return { full: false, cursor: null };
    });

    await expect(
      syncStorageConnection({
        target,
        run,
        logger: createScopedLogger("test"),
      }),
    ).resolves.toEqual({ status: "skipped" });
    expect(prisma.storageSyncState.findFirst).toHaveBeenCalledWith({
      where: {
        connectionKey: "raven:account-1",
        leaseToken: expect.any(String),
        leaseExpiresAt: { gt: expect.any(Date) },
      },
      select: { id: true },
    });
    expect(prisma.storageFile.upsert).not.toHaveBeenCalled();
    expect(prisma.storageFile.updateMany).not.toHaveBeenCalled();
  });

  it("fences page writes with the lease in one transaction", async () => {
    const run = vi.fn(async (_cursor, writePage) => {
      await writePage({ upserts: [ledgerEntry], deletedIds: ["deleted-file"] });
      return { full: false, cursor: null };
    });

    await syncStorageConnection({
      target,
      run,
      logger: createScopedLogger("test"),
    });

    expect(prisma.$executeRaw).not.toHaveBeenCalled();
    expect(prisma.$transaction.mock.calls[0][0]).toHaveLength(3);
    expect(prisma.storageSyncState.update).toHaveBeenCalledWith({
      where: {
        connectionKey: "raven:account-1",
        leaseToken: expect.any(String),
        leaseExpiresAt: { gt: expect.any(Date) },
      },
      data: { leaseExpiresAt: expect.any(Date) },
    });
  });

  it("ends skipped when the lease is taken over between the check and the write", async () => {
    prisma.storageSyncState.findFirst
      .mockResolvedValueOnce({ id: "state-1" } as never)
      .mockResolvedValueOnce(null);
    prisma.$transaction.mockRejectedValueOnce(
      Object.assign(new Error("Record not found"), { code: "P2025" }),
    );
    const run = vi.fn(async (_cursor, writePage) => {
      await writePage({ upserts: [ledgerEntry], deletedIds: [] });
      return { full: false, cursor: null };
    });

    await expect(
      syncStorageConnection({
        target,
        run,
        logger: createScopedLogger("test"),
      }),
    ).resolves.toEqual({ status: "skipped" });
    expect(prisma.storageSyncState.updateMany).not.toHaveBeenCalledWith(
      expect.objectContaining({ data: { lastError: expect.any(String) } }),
    );
  });

  it("keeps a record-not-found error from another statement as an error", async () => {
    prisma.$transaction.mockRejectedValueOnce(
      Object.assign(new Error("Record not found"), { code: "P2025" }),
    );
    const run = vi.fn(async (_cursor, writePage) => {
      await writePage({ upserts: [ledgerEntry], deletedIds: [] });
      return { full: false, cursor: null };
    });

    await expect(
      syncStorageConnection({
        target,
        run,
        logger: createScopedLogger("test"),
      }),
    ).resolves.toEqual({ status: "error" });
    expect(prisma.storageSyncState.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ data: { lastError: expect.any(String) } }),
    );
  });

  it("takes over a scan whose lease has expired", async () => {
    await expect(
      syncStorageConnection({
        target,
        run: vi.fn().mockResolvedValue({ full: false, cursor: null }),
        logger: createScopedLogger("test"),
      }),
    ).resolves.toEqual({ status: "synced", files: 0 });
    expect(prisma.storageSyncState.updateMany).toHaveBeenNthCalledWith(1, {
      where: {
        connectionKey: "raven:account-1",
        OR: [
          { leaseToken: expect.any(String) },
          { leaseToken: null },
          { leaseExpiresAt: { lte: expect.any(Date) } },
        ],
      },
      data: {
        leaseToken: expect.any(String),
        leaseExpiresAt: expect.any(Date),
        lastAttemptAt: expect.any(Date),
      },
    });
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
        spaceId: null,
        deletedAt: null,
        lastSeenAt: { lt: expect.any(Date) },
      },
      data: { deletedAt: expect.any(Date) },
    });
  });
});

const ledgerEntry = {
  fileId: "file-1",
  name: "fixture.txt",
  shared: false,
};

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((resolvePromise) => {
    resolve = resolvePromise;
  });
  return { promise, resolve };
}

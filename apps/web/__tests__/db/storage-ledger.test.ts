import { afterAll, beforeEach, describe, expect, it } from "vitest";
import prisma from "@/utils/prisma";
import { createScopedLogger } from "@/utils/logger";
import { syncStorageConnection } from "@/utils/storage-ledger/sync";
import {
  searchStorageFiles,
  storageSearchSchema,
} from "@/utils/storage-ledger/search";
import type { LedgerEntry, RunSource } from "@/utils/storage-ledger/types";

const logger = createScopedLogger("storage-ledger-db-test");
const userA = "storage-ledger-a";
const userB = "storage-ledger-b";
const ids = [userA, userB];

describe.skipIf(!process.env.RUN_DB_TESTS)("Storage ledger", () => {
  beforeEach(async () => {
    await cleanup();
    for (const userId of ids) {
      await prisma.user.create({
        data: { id: userId, email: `${userId}@example.com` },
      });
      const account = await prisma.account.create({
        data: { userId, provider: "google", providerAccountId: userId },
      });
      await prisma.emailAccount.create({
        data: {
          id: userId,
          email: `${userId}@example.com`,
          userId,
          accountId: account.id,
        },
      });
      await prisma.driveConnection.create({
        data: {
          id: `${userId}-conn`,
          provider: "google",
          email: `${userId}@example.com`,
          emailAccountId: userId,
        },
      });
    }
  });
  afterAll(cleanup);

  const target = (userId: string) =>
    ({
      source: "google",
      emailAccountId: userId,
      driveConnectionId: `${userId}-conn`,
    }) as const;

  const entry = (fileId: string, extra: Partial<LedgerEntry> = {}) => ({
    fileId,
    name: `${fileId}.pdf`,
    mimeType: "application/pdf",
    shared: false,
    modifiedAt: new Date("2026-12-01T00:00:00Z"),
    ...extra,
  });

  const runWith =
    (
      upserts: LedgerEntry[],
      opts: { full: boolean; deletedIds?: string[] },
    ): RunSource =>
    async (_cursor, onPage) => {
      await onPage({ upserts, deletedIds: opts.deletedIds ?? [] });
      return { cursor: "C1", full: opts.full };
    };

  it.each([
    "replaced",
    "expired",
  ])("stores nothing when the lease is %s before a page write", async (leaseLoss) => {
    const run: RunSource = async (_cursor, onPage) => {
      const state = await prisma.storageSyncState.findUniqueOrThrow({
        where: { connectionKey: `${userA}-conn` },
      });
      await prisma.storageSyncState.update({
        where: { connectionKey: `${userA}-conn` },
        data:
          leaseLoss === "replaced"
            ? { leaseToken: "replacement" }
            : { leaseExpiresAt: new Date(Date.now() - 1000) },
      });
      expect(state.leaseToken).not.toBe("replacement");
      await onPage({ upserts: [entry("lost")], deletedIds: [] });
      return { cursor: "C", full: false };
    };

    const outcome = await syncStorageConnection({
      target: target(userA),
      run,
      logger,
    });

    expect(outcome.status).toBe("skipped");
    expect(await prisma.storageFile.count()).toBe(0);
  });

  it("makes a second claim wait for a running write", async () => {
    await syncStorageConnection({
      target: target(userA),
      run: runWith([entry("shared")], { full: false }),
      logger,
    });
    const fileLock = prisma.$transaction([
      prisma.$executeRaw`
        UPDATE "StorageFile" SET "name" = "name"
        WHERE "connectionKey" = ${`${userA}-conn`} AND "fileId" = 'shared'
      `,
      prisma.$executeRaw`DO $$ BEGIN PERFORM pg_sleep(0.75); END $$`,
    ]);
    const first = syncStorageConnection({
      target: target(userA),
      run: runWith([entry("shared", { name: "first.pdf" })], { full: false }),
      logger,
    });
    await expect
      .poll(async () => {
        const locks = await prisma.$queryRaw<{ count: number }[]>`
          SELECT COUNT(*)::int AS count FROM pg_locks
          WHERE relation = '"StorageSyncState"'::regclass
            AND mode = 'RowExclusiveLock' AND granted
        `;
        return locks[0].count;
      })
      .toBeGreaterThan(0);
    const state = await prisma.storageSyncState.findUniqueOrThrow({
      where: { connectionKey: `${userA}-conn` },
    });
    let secondSettled = false;
    const secondClaim = prisma.storageSyncState
      .updateMany({
        where: {
          connectionKey: `${userA}-conn`,
          leaseToken: state.leaseToken ?? undefined,
        },
        data: { leaseExpiresAt: new Date(Date.now() + 60_000) },
      })
      .then((result) => {
        secondSettled = true;
        return result;
      });

    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(secondSettled).toBe(false);
    await fileLock;
    await expect(first).resolves.toEqual({ status: "synced", files: 1 });
    await expect(secondClaim).resolves.toEqual({ count: 1 });
    expect(
      await prisma.storageFile.findFirstOrThrow({
        where: { connectionKey: `${userA}-conn`, fileId: "shared" },
      }),
    ).toMatchObject({ name: "first.pdf" });
  });

  it("keeps one row per connection and file id and stores the cursor", async () => {
    await syncStorageConnection({
      target: target(userA),
      run: runWith([entry("f1")], { full: true }),
      logger,
    });
    await syncStorageConnection({
      target: target(userA),
      run: runWith([entry("f1", { name: "renamed.pdf" })], { full: false }),
      logger,
    });
    const rows = await prisma.storageFile.findMany({
      where: { emailAccountId: userA },
    });
    expect(rows).toHaveLength(1);
    expect(rows[0].name).toBe("renamed.pdf");
    const state = await prisma.storageSyncState.findUnique({
      where: { connectionKey: `${userA}-conn` },
    });
    expect(state?.cursor).toBe("C1");
    expect(state?.lastFullSyncAt).not.toBeNull();
  });

  it("marks deleted items and unseen files after a full pass, never removing rows", async () => {
    await syncStorageConnection({
      target: target(userA),
      run: runWith([entry("f1"), entry("f2"), entry("f3")], { full: true }),
      logger,
    });
    await syncStorageConnection({
      target: target(userA),
      run: runWith([], { full: false, deletedIds: ["f1"] }),
      logger,
    });
    await syncStorageConnection({
      target: target(userA),
      run: runWith([entry("f3")], { full: true }),
      logger,
    });
    const rows = await prisma.storageFile.findMany({
      where: { emailAccountId: userA },
      orderBy: { fileId: "asc" },
    });
    expect(rows.map((r) => [r.fileId, r.deletedAt !== null])).toEqual([
      ["f1", true],
      ["f2", true],
      ["f3", false],
    ]);
  });

  it("links a file to its source email through DocumentFiling", async () => {
    await prisma.documentFiling.create({
      data: {
        messageId: "msg-1",
        attachmentId: "att-1",
        filename: "f1.pdf",
        folderPath: "/x",
        fileId: "f1",
        driveConnectionId: `${userA}-conn`,
        emailAccountId: userA,
      },
    });
    await syncStorageConnection({
      target: target(userA),
      run: runWith([entry("f1")], { full: true }),
      logger,
    });
    const row = await prisma.storageFile.findFirstOrThrow({
      where: { fileId: "f1" },
    });
    expect([row.sourceMessageId, row.sourceAttachmentId]).toEqual([
      "msg-1",
      "att-1",
    ]);
  });

  it("stops without writing when the connection is disconnected mid-sync", async () => {
    const run: RunSource = async (_cursor, onPage) => {
      await onPage({ upserts: [entry("f1")], deletedIds: [] });
      await prisma.driveConnection.delete({ where: { id: `${userA}-conn` } });
      await onPage({ upserts: [entry("f2")], deletedIds: [] });
      return { cursor: "C", full: true };
    };
    const outcome = await syncStorageConnection({
      target: target(userA),
      run,
      logger,
    });
    expect(outcome.status).toBe("disconnected");
    expect(
      await prisma.storageFile.count({ where: { emailAccountId: userA } }),
    ).toBe(0);
  });

  it("deletes ledger rows when the connection is removed", async () => {
    await syncStorageConnection({
      target: target(userA),
      run: runWith([entry("f1")], { full: true }),
      logger,
    });
    await prisma.driveConnection.delete({ where: { id: `${userA}-conn` } });
    expect(
      await prisma.storageFile.count({ where: { emailAccountId: userA } }),
    ).toBe(0);
  });

  it("never returns another user's rows, with or without a mailbox id", async () => {
    await syncStorageConnection({
      target: target(userA),
      run: runWith([entry("mine", { name: "shared-name.pdf" })], {
        full: true,
      }),
      logger,
    });
    await syncStorageConnection({
      target: target(userB),
      run: runWith([entry("theirs", { name: "shared-name.pdf" })], {
        full: true,
      }),
      logger,
    });
    const filters = storageSearchSchema.parse({ query: "shared-name" });
    const own = await searchStorageFiles({ userId: userA, filters });
    expect(own.files.map((f) => f.id.length > 0 && f.emailAccountId)).toEqual([
      userA,
    ]);
    const crossed = await searchStorageFiles({
      userId: userA,
      emailAccountId: userB,
      filters,
    });
    expect(crossed.files).toEqual([]);
  });

  it("filters by source, type, date range and sender, hides deleted files", async () => {
    await prisma.emailMessage.create({
      data: {
        threadId: "t",
        messageId: "msg-9",
        date: new Date(),
        from: "Kris <kris@vendor.example>",
        fromDomain: "vendor.example",
        to: "me@example.com",
        read: true,
        sent: false,
        draft: false,
        inbox: true,
        emailAccountId: userA,
      },
    });
    await prisma.documentFiling.create({
      data: {
        messageId: "msg-9",
        attachmentId: "a",
        filename: "inv.pdf",
        folderPath: "/",
        fileId: "inv",
        driveConnectionId: `${userA}-conn`,
        emailAccountId: userA,
      },
    });
    await syncStorageConnection({
      target: target(userA),
      run: runWith(
        [
          entry("inv"),
          entry("img", {
            mimeType: "image/png",
            modifiedAt: new Date("2025-01-01"),
          }),
          entry("gone"),
        ],
        { full: true },
      ),
      logger,
    });
    await syncStorageConnection({
      target: target(userA),
      run: runWith([], { full: false, deletedIds: ["gone"] }),
      logger,
    });
    const search = (raw: object) =>
      searchStorageFiles({
        userId: userA,
        filters: storageSearchSchema.parse(raw),
      });
    expect((await search({})).files).toHaveLength(2);
    expect((await search({ type: "image" })).files.map((f) => f.name)).toEqual([
      "img.pdf",
    ]);
    expect((await search({ source: "microsoft" })).files).toEqual([]);
    expect(
      (await search({ modifiedFrom: "2026-01-01" })).files.map((f) => f.name),
    ).toEqual(["inv.pdf"]);
    expect(
      (await search({ senderEmail: "kris@vendor" })).files.map((f) => f.name),
    ).toEqual(["inv.pdf"]);
  });
});

async function cleanup() {
  await prisma.user.deleteMany({ where: { id: { in: ids } } });
}

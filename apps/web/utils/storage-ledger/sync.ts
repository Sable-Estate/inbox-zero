import { randomUUID } from "node:crypto";
import type { Prisma } from "@/generated/prisma/client";
import prisma from "@/utils/prisma";
import type { Logger } from "@/utils/logger";
import {
  StorageSyncHttpError,
  type LedgerEntry,
  type PassPage,
  type RunSource,
  type StorageSourceName,
} from "@/utils/storage-ledger/types";

const UPSERT_BATCH = 50;
const LEASE_DURATION_MS = 15 * 60 * 1000;

export type StorageSyncTarget = {
  /** Null for Raven Drive, which has no DriveConnection row. */
  driveConnectionId: string | null;
  /** Set for Dropbox and Box, which live in StorageConnection, not DriveConnection. */
  storageConnectionId?: string | null;
  emailAccountId: string;
  source: StorageSourceName;
  /** The team space / Shared Drive being read; null for the link's own pass. */
  spaceId?: string | null;
  spaceName?: string | null;
};

export type StorageSyncOutcome =
  | { files: number; status: "synced" }
  | { status: "skipped" }
  | { status: "disconnected" }
  | { status: "error" };

/** The link key every StorageFile row keeps, so the feed finds it unchanged. */
export function getConnectionKey(target: StorageSyncTarget) {
  if (target.storageConnectionId)
    return `storage:${target.storageConnectionId}`;
  return target.driveConnectionId ?? `raven:${target.emailAccountId}`;
}

/** Each space has its own sync state, cursor, lease and error. */
export function getSyncStateKey(target: StorageSyncTarget) {
  const connectionKey = getConnectionKey(target);
  return target.spaceId ? `${connectionKey}:${target.spaceId}` : connectionKey;
}

/** Runs one source for one connection and records the result in the ledger. */
export async function syncStorageConnection({
  target,
  run,
  logger,
}: {
  target: StorageSyncTarget;
  run: RunSource;
  logger: Logger;
}): Promise<StorageSyncOutcome> {
  const connectionKey = getConnectionKey(target);
  const stateKey = getSyncStateKey(target);
  const spaceId = target.spaceId ?? null;
  const startedAt = new Date();
  const leaseToken = randomUUID();
  let files = 0;

  if (!(await claimLease({ target, stateKey, startedAt, leaseToken }))) {
    return { status: "skipped" };
  }

  const heartbeat = setInterval(() => {
    renewLease(stateKey, leaseToken).catch(() => undefined);
  }, LEASE_DURATION_MS / 3);
  heartbeat.unref();

  try {
    await refreshSpaceName(target, connectionKey);
    const state = await prisma.storageSyncState.findUnique({
      where: { connectionKey: stateKey },
      select: { cursor: true },
    });

    const result = await run(state?.cursor ?? null, async (page) => {
      await assertStillConnected(target);
      await assertLease(stateKey, leaseToken);
      files += page.upserts.length;
      await writePage({
        target,
        connectionKey,
        stateKey,
        leaseToken,
        page,
        now: startedAt,
      });
    });

    if (result.full) {
      await assertStillConnected(target);
      await assertLease(stateKey, leaseToken);
      await prisma.$transaction([
        activeLeaseGuard(stateKey, leaseToken),
        prisma.storageFile.updateMany({
          where: {
            connectionKey,
            spaceId,
            deletedAt: null,
            lastSeenAt: { lt: startedAt },
          },
          data: { deletedAt: new Date() },
        }),
      ]);
    }

    await saveState({
      stateKey,
      leaseToken,
      data: {
        cursor: result.cursor,
        lastSyncAt: new Date(),
        lastError: null,
        ...(result.full && { lastFullSyncAt: new Date() }),
      },
    });
    return { status: "synced", files };
  } catch (error) {
    if (error instanceof SyncLeaseLostError) return { status: "skipped" };
    // The lease guard update raises P2025 when another scan took the lease
    // between the check and the write; the transaction rolled back, so skip.
    // A P2025 while we still hold the lease came from another statement.
    if (
      isRecordNotFoundError(error) &&
      !(await hasLease(stateKey, leaseToken))
    ) {
      return { status: "skipped" };
    }
    if (error instanceof ConnectionGoneError || isForeignKeyError(error)) {
      logger.info("Drive connection went away during storage sync", {
        connectionKey,
      });
      return { status: "disconnected" };
    }
    logger.error("Storage sync failed", {
      connectionKey,
      error: describeError(error),
    });
    // Keep the cursor so the next run resumes where this one stopped.
    await saveState({
      stateKey,
      leaseToken,
      data: { lastError: describeError(error) },
    }).catch(() => undefined);
    return { status: "error" };
  } finally {
    clearInterval(heartbeat);
    await prisma.storageSyncState.updateMany({
      where: { connectionKey: stateKey, leaseToken },
      data: { leaseToken: null, leaseExpiresAt: null },
    });
  }
}

class ConnectionGoneError extends Error {}
class SyncLeaseLostError extends Error {}

async function claimLease({
  target,
  stateKey,
  startedAt,
  leaseToken,
}: {
  target: StorageSyncTarget;
  stateKey: string;
  startedAt: Date;
  leaseToken: string;
}) {
  // Two runs may create the same state at once; the loser just goes on to claim.
  await prisma.storageSyncState.createMany({
    data: [
      {
        connectionKey: stateKey,
        source: target.source,
        driveConnectionId: target.driveConnectionId,
        storageConnectionId: target.storageConnectionId ?? null,
        emailAccountId: target.emailAccountId,
        spaceId: target.spaceId ?? null,
        spaceName: target.spaceName ?? null,
      },
    ],
    skipDuplicates: true,
  });
  const claim = await prisma.storageSyncState.updateMany({
    where: {
      connectionKey: stateKey,
      OR: [
        { leaseToken },
        { leaseToken: null },
        { leaseExpiresAt: { lte: startedAt } },
      ],
    },
    data: {
      leaseToken,
      leaseExpiresAt: new Date(startedAt.getTime() + LEASE_DURATION_MS),
      lastAttemptAt: startedAt,
    },
  });
  return claim.count === 1;
}

// A renamed space shows its new name at once, also when the pass only reads a
// change list and so rewrites no file.
async function refreshSpaceName(
  target: StorageSyncTarget,
  connectionKey: string,
) {
  if (!target.spaceId || !target.spaceName) return;
  await prisma.$transaction([
    prisma.storageSyncState.updateMany({
      where: { connectionKey: getSyncStateKey(target) },
      data: { spaceName: target.spaceName },
    }),
    prisma.storageFile.updateMany({
      where: {
        connectionKey,
        spaceId: target.spaceId,
        OR: [{ spaceName: null }, { spaceName: { not: target.spaceName } }],
      },
      data: { spaceName: target.spaceName },
    }),
  ]);
}

async function renewLease(stateKey: string, leaseToken: string) {
  await prisma.storageSyncState.updateMany({
    where: { connectionKey: stateKey, leaseToken },
    data: { leaseExpiresAt: new Date(Date.now() + LEASE_DURATION_MS) },
  });
}

async function assertLease(stateKey: string, leaseToken: string) {
  if (!(await hasLease(stateKey, leaseToken))) throw new SyncLeaseLostError();
}

async function hasLease(stateKey: string, leaseToken: string) {
  const lease = await prisma.storageSyncState.findFirst({
    where: {
      connectionKey: stateKey,
      leaseToken,
      leaseExpiresAt: { gt: new Date() },
    },
    select: { id: true },
  });
  return Boolean(lease);
}

async function assertStillConnected(target: StorageSyncTarget) {
  if (target.storageConnectionId) {
    const storage = await prisma.storageConnection.findUnique({
      where: { id: target.storageConnectionId },
      select: { isConnected: true },
    });
    if (!storage?.isConnected) throw new ConnectionGoneError();
    return;
  }
  if (!target.driveConnectionId) return;
  const connection = await prisma.driveConnection.findUnique({
    where: { id: target.driveConnectionId },
    select: { isConnected: true },
  });
  if (!connection?.isConnected) throw new ConnectionGoneError();
}

async function writePage({
  target,
  connectionKey,
  stateKey,
  leaseToken,
  page,
  now,
}: {
  target: StorageSyncTarget;
  connectionKey: string;
  stateKey: string;
  leaseToken: string;
  page: PassPage;
  now: Date;
}) {
  const operations: Prisma.PrismaPromise<unknown>[] = [];
  const spaceId = target.spaceId ?? null;
  const spaceName = target.spaceName ?? null;

  for (let i = 0; i < page.upserts.length; i += UPSERT_BATCH) {
    const batch = page.upserts.slice(i, i + UPSERT_BATCH);
    const filings = await findFilings(target, batch);
    const fields = (entry: LedgerEntry) => ({
      ...toRow(entry, now),
      ...filings.get(entry.fileId),
      spaceId,
      spaceName,
    });
    const create = (entry: LedgerEntry) => ({
      ...fields(entry),
      fileId: entry.fileId,
      connectionKey,
      source: target.source,
      driveConnectionId: target.driveConnectionId,
      storageConnectionId: target.storageConnectionId ?? null,
      emailAccountId: target.emailAccountId,
    });
    // A file the provider puts in a Shared Drive belongs to that drive's pass:
    // the person's own pass may add it but never takes its space away.
    const inDrive = (entry: LedgerEntry) => !spaceId && Boolean(entry.driveId);
    operations.push(
      ...batch
        .filter((entry) => !inDrive(entry))
        .map((entry) =>
          prisma.storageFile.upsert({
            where: {
              connectionKey_fileId: { connectionKey, fileId: entry.fileId },
            },
            create: create(entry),
            update: { ...fields(entry), deletedAt: null },
          }),
        ),
    );
    const guarded = batch.filter(inDrive);
    if (guarded.length) {
      operations.push(
        prisma.storageFile.createMany({
          data: guarded.map(create),
          skipDuplicates: true,
        }),
        ...guarded.map((entry) =>
          prisma.storageFile.updateMany({
            where: {
              connectionKey,
              fileId: entry.fileId,
              OR: [{ spaceId: null }, { spaceId: { not: entry.driveId } }],
            },
            data: { ...fields(entry), deletedAt: null },
          }),
        ),
      );
    }
  }

  if (page.deletedIds.length) {
    operations.push(
      prisma.storageFile.updateMany({
        where: {
          connectionKey,
          spaceId,
          fileId: { in: page.deletedIds },
          deletedAt: null,
        },
        data: { deletedAt: new Date() },
      }),
    );
  }

  if (operations.length) {
    await prisma.$transaction([
      activeLeaseGuard(stateKey, leaseToken),
      ...operations,
    ]);
  }
}

function activeLeaseGuard(stateKey: string, leaseToken: string) {
  // Updating the row holds its lock and rolls back every write when it is absent.
  return prisma.storageSyncState.update({
    where: {
      connectionKey: stateKey,
      leaseToken,
      leaseExpiresAt: { gt: new Date() },
    },
    data: { leaseExpiresAt: new Date(Date.now() + LEASE_DURATION_MS) },
  });
}

// A DocumentFiling row with the same connection and drive file id says which
// email attachment the file came from.
async function findFilings(target: StorageSyncTarget, batch: LedgerEntry[]) {
  const filings = new Map<
    string,
    { sourceAttachmentId: string; sourceMessageId: string }
  >();
  if (!target.driveConnectionId) return filings;
  const rows = await prisma.documentFiling.findMany({
    where: {
      emailAccountId: target.emailAccountId,
      driveConnectionId: target.driveConnectionId,
      fileId: { in: batch.map((entry) => entry.fileId) },
    },
    select: { fileId: true, messageId: true, attachmentId: true },
  });
  for (const row of rows) {
    if (row.fileId)
      filings.set(row.fileId, {
        sourceMessageId: row.messageId,
        sourceAttachmentId: row.attachmentId,
      });
  }
  return filings;
}

function toRow(entry: LedgerEntry, now: Date) {
  return {
    name: entry.name,
    mimeType: entry.mimeType ?? null,
    sizeBytes: entry.sizeBytes === undefined ? null : BigInt(entry.sizeBytes),
    folderPath: entry.folderPath ?? null,
    providerCreatedAt: entry.createdAt ?? null,
    providerModifiedAt: entry.modifiedAt ?? null,
    ownerEmail: entry.ownerEmail ?? null,
    shared: entry.shared,
    webUrl: entry.webUrl ?? null,
    checksum: entry.checksum ?? null,
    lastSeenAt: now,
  };
}

async function saveState({
  stateKey,
  leaseToken,
  data,
}: {
  stateKey: string;
  leaseToken: string;
  data: {
    cursor?: string | null;
    lastError: string | null;
    lastFullSyncAt?: Date;
    lastSyncAt?: Date;
  };
}) {
  await prisma.storageSyncState.updateMany({
    where: { connectionKey: stateKey, leaseToken },
    data,
  });
}

function isForeignKeyError(error: unknown) {
  return (
    typeof error === "object" &&
    error !== null &&
    (error as { code?: string }).code === "P2003"
  );
}

function isRecordNotFoundError(error: unknown) {
  return (
    typeof error === "object" &&
    error !== null &&
    (error as { code?: string }).code === "P2025"
  );
}

// Only the kind of a failure is kept: a foreign error's message can carry a
// file name or an address.
function describeError(error: unknown) {
  if (error instanceof StorageSyncHttpError) return error.message;
  const name = error instanceof Error ? error.name : "";
  const code = (error as { code?: unknown } | null)?.code;
  const safe = (value: unknown, max: number) =>
    (typeof value === "string" || typeof value === "number") &&
    String(value).length <= max &&
    /^[\w.-]+$/.test(String(value))
      ? String(value)
      : null;
  return [safe(name, 60) ?? "Error", safe(code, 40)].filter(Boolean).join(" ");
}

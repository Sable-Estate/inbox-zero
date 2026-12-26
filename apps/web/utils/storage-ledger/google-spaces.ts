import type { DriveConnection } from "@/generated/prisma/client";
import prisma from "@/utils/prisma";
import type { RunClock } from "@/utils/engine/run-clock";
import type { Logger } from "@/utils/logger";
import { createDriveProviderWithRefresh } from "@/utils/drive/provider";
import {
  GoogleDriveLostError,
  listGoogleDrives,
  probeGoogleDrive,
  runGoogleSource,
  type GoogleDrive,
} from "@/utils/storage-ledger/google-source";
import {
  getConnectionKey,
  syncStorageConnection,
  type StorageSyncOutcome,
} from "@/utils/storage-ledger/sync";
import {
  StorageSyncHttpError,
  type RunSource,
} from "@/utils/storage-ledger/types";

type Outcome = { source: string; outcome: StorageSyncOutcome };

/**
 * One Google link: every Shared Drive the person can read through its own
 * first listing and change list, then the person's own pass, which leaves
 * those drives alone. A drive that is gone for this person loses its rows and
 * state; every other failure, a rate limit included, removes nothing.
 */
export async function syncGoogleConnection({
  connection,
  emailAccountId,
  logger,
  clock,
}: {
  connection: DriveConnection;
  emailAccountId: string;
  logger: Logger;
  /** Once expired, no further drive is started; the own pass always runs. */
  clock?: RunClock;
}): Promise<Outcome[]> {
  const outcomes: Outcome[] = [];
  const linkKey = getConnectionKey({
    source: "google",
    emailAccountId,
    driveConnectionId: connection.id,
  });
  const tokenOf = async () =>
    (await createDriveProviderWithRefresh(connection, logger)).getAccessToken();

  const stored = await prisma.storageSyncState.findMany({
    where: {
      driveConnectionId: connection.id,
      source: "google",
      spaceId: { not: null },
    },
    select: {
      spaceId: true,
      spaceName: true,
      lastFullSyncAt: true,
      lastAttemptAt: true,
    },
  });
  // The drive not tried for longest comes first, so a run that ends early
  // leaves its turn to the next one.
  const attempted = new Map<string, number>();
  const spaces = new Map<string, string | null>();
  // Only a drive that has been listed in full is left to its own pass; until
  // then its files stay with the person's own pass, so a failing first listing
  // cannot make files that were already shown disappear.
  const listedBefore = new Set<string>();
  for (const state of stored) {
    if (!state.spaceId) continue;
    spaces.set(state.spaceId, state.spaceName);
    attempted.set(state.spaceId, state.lastAttemptAt?.getTime() ?? 0);
    if (state.lastFullSyncAt) listedBefore.add(state.spaceId);
  }

  let discover = false;
  try {
    const listing = await listGoogleDrives({ token: await tokenOf() });
    if (listing.kind === "limited") {
      discover = true;
    } else {
      const known = new Map(
        listing.drives.map((drive: GoogleDrive) => [
          drive.id,
          drive.name || null,
        ]),
      );
      // Only a complete list may say that a drive is no longer there.
      for (const driveId of [...spaces.keys()]) {
        if (!known.has(driveId)) {
          await removeGoogleSpace({ linkKey, driveId });
          spaces.delete(driveId);
          listedBefore.delete(driveId);
        }
      }
      for (const [driveId, name] of known) spaces.set(driveId, name);
    }
  } catch (error) {
    logger.warn("Could not list Shared Drives; nothing was removed", {
      error: describeFailure(error),
    });
    outcomes.push({ source: "google", outcome: { status: "error" } });
    discover = true;
  }

  const lastTried = (driveId: string) => attempted.get(driveId) ?? 0;
  const dueFirst = (driveIds: string[]) =>
    driveIds.sort((a, b) => lastTried(a) - lastTried(b));

  const readDrive = async (
    driveId: string,
    name: string | null,
    fromScratch: boolean,
  ) => {
    const result = await syncDrive({
      connection,
      emailAccountId,
      driveId,
      name,
      fromScratch,
      logger,
    });
    outcomes.push({ source: "google", outcome: result.outcome });
    if (result.lost) {
      spaces.delete(driveId);
      listedBefore.delete(driveId);
    }
  };

  // Drives read before only need their change list; the person's own pass
  // follows, and drives with a first listing still to do come after it. Drives
  // waiting for a first listing are not kept back by those read before: a
  // drive is read before the own pass only while it is not tried more lately
  // than any of them.
  const unlisted = () =>
    [...spaces.keys()].filter((driveId) => !listedBefore.has(driveId));
  const oldestUnlisted = Math.min(
    ...unlisted().map(lastTried),
    Number.POSITIVE_INFINITY,
  );
  for (const driveId of dueFirst(
    [...spaces.keys()].filter((id) => listedBefore.has(id)),
  )) {
    if (clock?.expired() || lastTried(driveId) > oldestUnlisted) break;
    await readDrive(driveId, spaces.get(driveId) ?? null, false);
  }

  const found = new Map<string, string | null>();
  const ownOutcome = await syncStorageConnection({
    target: {
      source: "google",
      emailAccountId,
      driveConnectionId: connection.id,
    },
    run: async (cursor, onPage) => {
      const token = await tokenOf();
      const seen = new Set<string>();
      // Read once the lease is ours: a drive removed since is not left out, and
      // a removal from now on ends this pass through the lease.
      const listed = await prisma.storageSyncState.findMany({
        where: {
          driveConnectionId: connection.id,
          source: "google",
          spaceId: { not: null },
          lastFullSyncAt: { not: null },
        },
        select: { spaceId: true },
      });
      const result = await runGoogleSource({
        token,
        cursor,
        skipDriveIds: new Set(
          listed.flatMap((state) => (state.spaceId ? [state.spaceId] : [])),
        ),
        findDrives: discover,
        onDriveSeen: (driveId) => seen.add(driveId),
        onPage,
      });
      if (!discover) return result;
      // The drives found are checked and kept before the cursor is saved, so a
      // stop after this pass cannot lose them.
      let checked = true;
      for (const driveId of seen) {
        if (spaces.has(driveId)) continue;
        try {
          if ((await probeGoogleDrive({ token, driveId })) === "lost") continue;
          await prisma.storageSyncState.createMany({
            data: [
              {
                connectionKey: `${linkKey}:${driveId}`,
                source: "google",
                driveConnectionId: connection.id,
                emailAccountId,
                spaceId: driveId,
              },
            ],
            skipDuplicates: true,
          });
          found.set(driveId, null);
        } catch (error) {
          checked = false;
          logger.warn("Could not check a Shared Drive", {
            error: describeFailure(error),
          });
        }
      }
      // A drive that could not be checked is looked for again with the next pass.
      return checked ? result : { ...result, cursor: null };
    },
    logger,
  });
  outcomes.push({ source: "google", outcome: ownOutcome });

  // Drives whose files the own pass did not leave alone are listed from
  // scratch, so a stale cursor can never keep the own pass's rows in place. A
  // pass that was skipped belongs to another run, which does these reads.
  if (ownOutcome.status !== "skipped") {
    for (const [driveId, name] of found) spaces.set(driveId, name);
    for (const driveId of dueFirst(unlisted())) {
      if (clock?.expired()) break;
      await readDrive(driveId, spaces.get(driveId) ?? null, true);
    }
  }
  return outcomes;
}

async function syncDrive({
  connection,
  emailAccountId,
  driveId,
  name,
  fromScratch,
  logger,
}: {
  connection: DriveConnection;
  emailAccountId: string;
  driveId: string;
  name: string | null;
  fromScratch: boolean;
  logger: Logger;
}): Promise<{ outcome: StorageSyncOutcome; lost: boolean }> {
  let lost = false;
  const run: RunSource = async (cursor, onPage) => {
    const token = (
      await createDriveProviderWithRefresh(connection, logger)
    ).getAccessToken();
    try {
      return await runGoogleSource({
        token,
        cursor: fromScratch ? null : cursor,
        driveId,
        onPage,
      });
    } catch (error) {
      if (!(error instanceof GoogleDriveLostError)) throw error;
      lost = true;
      return { cursor: null, full: false };
    }
  };
  const outcome = await syncStorageConnection({
    target: {
      source: "google",
      emailAccountId,
      driveConnectionId: connection.id,
      spaceId: driveId,
      spaceName: name,
    },
    run,
    logger,
  });
  if (lost) {
    await removeGoogleSpace({
      linkKey: getConnectionKey({
        source: "google",
        emailAccountId,
        driveConnectionId: connection.id,
      }),
      driveId,
    });
  }
  return { outcome, lost };
}

// Provider error bodies can carry names; only the status and reason are logged.
function describeFailure(error: unknown) {
  return error instanceof StorageSyncHttpError
    ? { status: error.status, reason: error.reason }
    : { name: error instanceof Error ? error.name : "UnknownError" };
}

/**
 * Removes a Shared Drive's rows and state and empties the person's own
 * cursor in one transaction, so files still shared singly come back with the
 * next own pass.
 */
export async function removeGoogleSpace({
  linkKey,
  driveId,
}: {
  linkKey: string;
  driveId: string;
}) {
  await prisma.$transaction([
    prisma.storageFile.deleteMany({
      where: { connectionKey: linkKey, spaceId: driveId },
    }),
    prisma.storageSyncState.deleteMany({
      where: { connectionKey: `${linkKey}:${driveId}` },
    }),
    // Ending a running own pass too, so it cannot save its cursor over this one.
    prisma.storageSyncState.updateMany({
      where: { connectionKey: linkKey },
      data: { cursor: null, leaseToken: null, leaseExpiresAt: null },
    }),
  ]);
}

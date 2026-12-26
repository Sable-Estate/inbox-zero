import type { DriveConnection } from "@/generated/prisma/client";
import prisma from "@/utils/prisma";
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
import type { RunSource } from "@/utils/storage-ledger/types";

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
}: {
  connection: DriveConnection;
  emailAccountId: string;
  logger: Logger;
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
    select: { spaceId: true, spaceName: true },
  });
  const spaces = new Map<string, string | null>(
    stored.flatMap((state) =>
      state.spaceId ? [[state.spaceId, state.spaceName] as const] : [],
    ),
  );

  let limited = false;
  try {
    const listing = await listGoogleDrives({ token: await tokenOf() });
    if (listing.kind === "limited") {
      limited = true;
    } else {
      const known = new Map(
        listing.drives.map((drive: GoogleDrive) => [
          drive.id,
          drive.name || null,
        ]),
      );
      // Only a complete list may say that a drive is no longer there.
      for (const driveId of spaces.keys()) {
        if (!known.has(driveId)) {
          await removeGoogleSpace({ linkKey, driveId });
          spaces.delete(driveId);
        }
      }
      for (const [driveId, name] of known) spaces.set(driveId, name);
    }
  } catch (error) {
    logger.warn("Could not list Shared Drives; nothing was removed", { error });
    outcomes.push({ source: "google", outcome: { status: "error" } });
  }

  const skipDriveIds = new Set(spaces.keys());
  for (const [driveId, name] of [...spaces]) {
    outcomes.push(
      await syncDrive({ connection, emailAccountId, driveId, name, logger }),
    );
  }

  const seen = new Set<string>();
  outcomes.push({
    source: "google",
    outcome: await syncStorageConnection({
      target: {
        source: "google",
        emailAccountId,
        driveConnectionId: connection.id,
      },
      run: async (cursor, onPage) =>
        runGoogleSource({
          token: await tokenOf(),
          cursor,
          skipDriveIds,
          findDrives: limited,
          onDriveSeen: (driveId) => seen.add(driveId),
          onPage,
        }),
      logger,
    }),
  });

  if (limited) {
    for (const driveId of seen) {
      if (skipDriveIds.has(driveId)) continue;
      try {
        const reachable =
          (await probeGoogleDrive({ token: await tokenOf(), driveId })) ===
          "reachable";
        if (!reachable) continue;
        outcomes.push(
          await syncDrive({
            connection,
            emailAccountId,
            driveId,
            name: null,
            logger,
          }),
        );
      } catch (error) {
        logger.warn("Could not check a Shared Drive", { error });
      }
    }
  }
  return outcomes;
}

async function syncDrive({
  connection,
  emailAccountId,
  driveId,
  name,
  logger,
}: {
  connection: DriveConnection;
  emailAccountId: string;
  driveId: string;
  name: string | null;
  logger: Logger;
}): Promise<Outcome> {
  let lost = false;
  const run: RunSource = async (cursor, onPage) => {
    const token = (
      await createDriveProviderWithRefresh(connection, logger)
    ).getAccessToken();
    try {
      return await runGoogleSource({ token, cursor, driveId, onPage });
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
  return { source: "google", outcome };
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
    prisma.storageSyncState.updateMany({
      where: { connectionKey: linkKey },
      data: { cursor: null },
    }),
  ]);
}

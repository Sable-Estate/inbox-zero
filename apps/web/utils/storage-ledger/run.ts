import prisma from "@/utils/prisma";
import type { RunClock } from "@/utils/engine/run-clock";
import type { Logger } from "@/utils/logger";
import { createDriveProviderWithRefresh } from "@/utils/drive/provider";
import { getPdsConfig, pdsCall, type PdsConfig } from "@/utils/mcp/pds";
import { ownDrive, resolveDriveSpace } from "@/utils/mcp/drive-folders";
import { listTeamSpaces } from "@/utils/mcp/team-spaces";
import { getRavenDriveStatus } from "@/utils/mcp/drive-access";
import { runBoxSource } from "@/utils/storage-ledger/box-source";
import { runDropboxSource } from "@/utils/storage-ledger/dropbox-source";
import { isStorageProviderEnabled } from "@/utils/storage/oauth";
import { getStorageAccessToken } from "@/utils/storage/token";
import { syncGoogleConnection } from "@/utils/storage-ledger/google-spaces";
import { runMicrosoftSource } from "@/utils/storage-ledger/microsoft-source";
import {
  runRavenSource,
  type RavenItem,
} from "@/utils/storage-ledger/raven-source";
import {
  getConnectionKey,
  syncStorageConnection,
  type StorageSyncOutcome,
} from "@/utils/storage-ledger/sync";
import type { RunSource } from "@/utils/storage-ledger/types";

/**
 * Syncs every connected drive of one mailbox. Raven Drive is included when
 * asked for (the Storage screen) or when it has synced before (the cron), so
 * the cron never creates a drive space for anyone.
 */
export async function syncStorageForEmailAccount({
  emailAccountId,
  includeRaven,
  logger,
  clock,
}: {
  emailAccountId: string;
  includeRaven: boolean;
  logger: Logger;
  /** Once expired, no further team space or Shared Drive is started. */
  clock?: RunClock;
}) {
  const emailAccount = await prisma.emailAccount.findUnique({
    where: { id: emailAccountId },
    select: { userId: true },
  });
  if (!emailAccount) return [];

  const connections = await prisma.driveConnection.findMany({
    where: { emailAccountId, isConnected: true },
  });
  const outcomes: { source: string; outcome: StorageSyncOutcome }[] = [];

  for (const connection of connections) {
    if (connection.provider === "google") {
      outcomes.push(
        ...(await syncGoogleConnection({
          connection,
          emailAccountId,
          logger,
          clock,
        })),
      );
      continue;
    }
    const target = {
      source: "microsoft",
      emailAccountId,
      driveConnectionId: connection.id,
    } as const;
    const run: RunSource = async (cursor, onPage) => {
      const provider = await createDriveProviderWithRefresh(connection, logger);
      return runMicrosoftSource({
        token: provider.getAccessToken(),
        cursor,
        onPage,
      });
    };
    outcomes.push({
      source: "microsoft",
      outcome: await syncStorageConnection({ target, run, logger }),
    });
  }

  const storageConnections = await prisma.storageConnection.findMany({
    where: { emailAccountId, isConnected: true },
  });
  for (const connection of storageConnections) {
    if (!isStorageProviderEnabled(connection.provider)) continue;
    const source = connection.provider;
    const target = {
      source,
      emailAccountId,
      driveConnectionId: null,
      storageConnectionId: connection.id,
    } as const;
    const run: RunSource = async (cursor, onPage) => {
      const token = await getStorageAccessToken({ connection, logger });
      return source === "dropbox"
        ? runDropboxSource({ token, cursor, onPage })
        : runBoxSource({ token, cursor, onPage });
    };
    outcomes.push({
      source,
      outcome: await syncStorageConnection({ target, run, logger }),
    });
  }

  const ravenTarget = {
    source: "raven_drive",
    emailAccountId,
    driveConnectionId: null,
  } as const;
  const ravenKey = getConnectionKey(ravenTarget);
  const ravenStatus = getPdsConfig()
    ? await getRavenDriveStatus(emailAccount.userId)
    : ("off" as const);
  if (getPdsConfig() && ravenStatus !== "off") {
    if (
      ravenStatus === "ready" &&
      (includeRaven || (await hasSyncedBefore(ravenKey)))
    ) {
      const run: RunSource = async (_cursor, onPage) => {
        const { driveConfig, driveId, fetchFn } = await ownDrive({
          userId: emailAccount.userId,
          emailAccountId,
        });
        return runRavenSource({
          onPage,
          listFolder: ravenListFolder(driveConfig, driveId, fetchFn),
        });
      };
      outcomes.push({
        source: "raven_drive",
        outcome: await syncStorageConnection({
          target: ravenTarget,
          run,
          logger,
        }),
      });
    }

    // Team spaces are read even when the person's own space is not ready yet;
    // resolving each one checks this mailbox's membership again.
    const teamSpaces = await listTeamSpaces(emailAccountId);
    const attempts = await prisma.storageSyncState.findMany({
      where: { emailAccountId, source: "raven_drive", spaceId: { not: null } },
      select: { spaceId: true, lastAttemptAt: true },
    });
    const lastTried = new Map(
      attempts.map((a) => [a.spaceId, a.lastAttemptAt?.getTime() ?? 0]),
    );
    teamSpaces.sort(
      (a, b) => (lastTried.get(a.id) ?? 0) - (lastTried.get(b.id) ?? 0),
    );
    for (const space of teamSpaces) {
      if (clock?.expired()) break;
      const run: RunSource = async (_cursor, onPage) => {
        const { driveConfig, driveId, fetchFn } = await resolveDriveSpace({
          userId: emailAccount.userId,
          emailAccountId,
          spaceId: space.id,
        });
        return runRavenSource({
          onPage,
          listFolder: ravenListFolder(driveConfig, driveId, fetchFn),
        });
      };
      outcomes.push({
        source: "raven_drive",
        outcome: await syncStorageConnection({
          target: { ...ravenTarget, spaceId: space.id, spaceName: space.name },
          run,
          logger,
        }),
      });
    }

    // A space this mailbox no longer belongs to loses its rows and state.
    // Read again: a person who joined a team during the walks above keeps the space.
    const liveSpaceIds = new Set(
      (await listTeamSpaces(emailAccountId)).map((space) => space.id),
    );
    const spaceStates = await prisma.storageSyncState.findMany({
      where: { emailAccountId, source: "raven_drive", spaceId: { not: null } },
      select: { spaceId: true },
    });
    for (const state of spaceStates) {
      if (state.spaceId && !liveSpaceIds.has(state.spaceId)) {
        await prisma.$transaction([
          prisma.storageFile.deleteMany({
            where: { connectionKey: ravenKey, spaceId: state.spaceId },
          }),
          prisma.storageSyncState.deleteMany({
            where: { connectionKey: `${ravenKey}:${state.spaceId}` },
          }),
        ]);
      }
    }
  }

  return outcomes;
}

function ravenListFolder(
  driveConfig: PdsConfig,
  driveId: string,
  fetchFn: typeof fetch,
) {
  return async ({
    folderId,
    marker,
    limit,
  }: {
    folderId: string;
    marker?: string;
    limit: number;
  }) => {
    const result = await pdsCall<{
      items?: RavenItem[];
      next_marker?: string;
    }>(
      driveConfig,
      "/v2/file/list",
      {
        drive_id: driveId,
        parent_file_id: folderId,
        limit,
        ...(marker ? { marker } : {}),
        fields: "*",
      },
      fetchFn,
    );
    return {
      items: result.items ?? [],
      nextMarker: result.next_marker || undefined,
    };
  };
}

async function hasSyncedBefore(connectionKey: string) {
  const state = await prisma.storageSyncState.findUnique({
    where: { connectionKey },
    select: { id: true },
  });
  return !!state;
}

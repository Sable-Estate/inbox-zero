import prisma from "@/utils/prisma";
import { pdsCall, type PdsConfig } from "@/utils/mcp/pds";
import {
  getPersonalRavenDriveAvailability,
  ownDrive,
  resolveDriveSpace,
  type Base,
} from "@/utils/mcp/drive-folders";
import { listTeamSpaces } from "@/utils/mcp/team-spaces";

export async function listRavenDriveSpaces({
  userId,
  emailAccountId,
  logger,
  fetchFn,
}: Base) {
  const accounts = await prisma.emailAccount.findMany({
    where: { userId },
    select: { id: true, email: true },
  });
  const ownAvailability = await getPersonalRavenDriveAvailability({
    userId,
    email:
      accounts.find((account) => account.id === emailAccountId)?.email ??
      accounts[0]?.email ??
      "",
  });
  const spaces: {
    id: string;
    name: string;
    kind: "own" | "team";
    emailAccountId: string;
    usedBytes: number | null;
    totalBytes: number | null;
    teamId?: string;
    organizationId?: string;
    canShare: boolean;
    unavailable?: boolean;
  }[] = [];
  const seen = new Set<string>();

  if (ownAvailability.ready) {
    try {
      const own = await ownDrive({ userId, emailAccountId, fetchFn });
      const usage = await driveUsage(own.driveConfig, own.driveId, own.fetchFn);
      spaces.push({
        id: own.driveId,
        name: "My Raven Drive",
        kind: "own",
        emailAccountId: own.emailAccount.id,
        ...usage,
        canShare: true,
      });
      seen.add(own.driveId);
    } catch {
      logger.warn("Could not load the personal Raven Drive space");
    }
  }

  if (!ownAvailability.ready && ownAvailability.reason === "off") {
    return { spaces, availability: ownAvailability.reason };
  }

  for (const account of accounts) {
    let teams: Awaited<ReturnType<typeof listTeamSpaces>>;
    try {
      teams = await listTeamSpaces(account.id);
    } catch {
      continue;
    }
    for (const team of teams) {
      if (seen.has(team.id)) continue;
      try {
        const resolved = await resolveDriveSpace({
          userId,
          emailAccountId: account.id,
          spaceId: team.id,
          fetchFn,
        });
        const usage = await driveUsage(
          resolved.driveConfig,
          resolved.driveId,
          resolved.fetchFn,
        );
        spaces.push({
          id: team.id,
          name: team.name,
          kind: "team",
          emailAccountId: account.id,
          ...usage,
          teamId: team.teamId,
          organizationId: team.organizationId,
          canShare: Boolean(resolved.driveConfig.userId),
        });
      } catch {
        spaces.push({
          id: team.id,
          name: team.name,
          kind: "team",
          emailAccountId: account.id,
          usedBytes: null,
          totalBytes: null,
          teamId: team.teamId,
          organizationId: team.organizationId,
          canShare: false,
          unavailable: true,
        });
      }
      seen.add(team.id);
    }
  }
  logger.info("Listed Raven Drive screen spaces", { count: spaces.length });
  return {
    spaces,
    availability: ownAvailability.ready ? "ready" : ownAvailability.reason,
  };
}

async function driveUsage(
  config: PdsConfig,
  driveId: string,
  fetchFn: typeof fetch,
) {
  const result = await pdsCall<{ used_size?: number; total_size?: number }>(
    config,
    "/v2/drive/get",
    { drive_id: driveId },
    fetchFn,
  );
  return {
    usedBytes: result.used_size ?? null,
    totalBytes: result.total_size ?? null,
  };
}

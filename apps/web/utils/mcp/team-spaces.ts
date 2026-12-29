import { assertDriveLinkActive } from "@/utils/mcp/drive-link";
import { resolveMcpEmailAccount } from "@/utils/mcp/account-selection";
import { mcpAccountSelectorShape } from "@/utils/mcp/email-tools";
import type { Logger } from "@/utils/logger";
import prisma from "@/utils/prisma";
import { getPdsConfig, type PdsConfig } from "@/utils/mcp/pds";

/** Ready team spaces of the teams this mailbox's organization member is on. */
export async function listTeamSpaces(emailAccountId: string) {
  const memberships = await prisma.orgTeamMember.findMany({
    where: {
      member: { emailAccountId },
      team: { spaceStatus: "READY", pdsDriveId: { not: null } },
    },
    select: {
      team: {
        select: {
          id: true,
          organizationId: true,
          name: true,
          pdsDriveId: true,
          quotaBytes: true,
        },
      },
    },
  });
  return memberships.flatMap(({ team }) =>
    team.pdsDriveId
      ? [
          {
            id: team.pdsDriveId,
            teamId: team.id,
            organizationId: team.organizationId,
            name: `${team.name} team space`,
            kind: "team" as const,
            totalBytes: Number(team.quotaBytes),
          },
        ]
      : [],
  );
}

/**
 * Drive settings for one team space, or null when the space is not one of this
 * mailbox's teams. Team drives belong to a group, so they are always reached
 * with the admin AccessKey and an explicit drive id, never the shared user key.
 */
export async function resolveTeamSpaceConfig({
  userId,
  emailAccountId,
  spaceId,
}: {
  userId: string;
  emailAccountId: string;
  spaceId: string;
}): Promise<PdsConfig | null> {
  await assertDriveLinkActive(userId);
  const team = (await listTeamSpaces(emailAccountId)).find(
    (space) => space.id === spaceId,
  );
  if (!team) return null;
  const config = getPdsConfig();
  if (!config?.accessKeyId || !config.accessKeySecret)
    throw new Error("The Raven Drive admin key is not set up.");
  const person = await prisma.user.findUnique({
    where: { id: userId },
    select: { pdsUserId: true },
  });
  return {
    ...config,
    apiKey: undefined,
    userId: person?.pdsUserId ?? undefined,
    driveId: team.id,
  };
}

export const listMyTeamsInputShape = { ...mcpAccountSelectorShape };

export async function listMyTeamsForMcp({
  userId,
  emailAccountId,
  emailAddress,
  logger,
}: {
  userId: string;
  emailAccountId?: string;
  emailAddress?: string;
  logger: Logger;
}) {
  await assertDriveLinkActive(userId);
  const emailAccount = await resolveMcpEmailAccount({
    userId,
    emailAccountId,
    emailAddress,
  });
  const memberships = await prisma.orgTeamMember.findMany({
    where: { member: { emailAccountId: emailAccount.id } },
    select: {
      role: true,
      team: {
        select: {
          id: true,
          name: true,
          description: true,
          pdsDriveId: true,
          quotaBytes: true,
          spaceStatus: true,
        },
      },
    },
    orderBy: { team: { name: "asc" } },
  });
  logger.info("Listed teams", { count: memberships.length });
  return {
    emailAccount,
    teams: memberships.map(({ role, team }) => ({
      id: team.id,
      name: team.name,
      description: team.description ?? undefined,
      role,
      space: {
        status: team.spaceStatus,
        spaceId: team.spaceStatus === "READY" ? team.pdsDriveId : undefined,
        totalBytes: Number(team.quotaBytes),
      },
    })),
  };
}

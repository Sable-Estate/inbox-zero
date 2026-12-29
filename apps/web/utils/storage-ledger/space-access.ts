import { Prisma } from "@/generated/prisma/client";
import prisma from "@/utils/prisma";

/**
 * The one rule for who may read a Raven Drive team-space file: an OrgTeamMember
 * for that file's own mailbox sits on a team whose space is the file's space.
 * Membership is read fresh on every request, so a person taken off the team
 * loses the file at once, even while a pass is writing. Own files (no space)
 * and Google Shared Drive files (guarded by removal in the next pass) pass.
 */
export async function teamSpaceAccessWhere(
  scope: Prisma.EmailAccountWhereInput,
): Promise<Prisma.StorageFileWhereInput> {
  const memberships = await prisma.orgTeamMember.findMany({
    where: {
      member: { emailAccount: scope },
      team: { pdsDriveId: { not: null } },
    },
    select: {
      member: { select: { emailAccountId: true } },
      team: { select: { pdsDriveId: true } },
    },
  });
  const allowed = memberships.flatMap(({ member, team }) =>
    team.pdsDriveId
      ? [{ emailAccountId: member.emailAccountId, spaceId: team.pdsDriveId }]
      : [],
  );
  const branches: Prisma.StorageFileWhereInput[] = [
    { spaceId: null },
    { source: { not: "raven_drive" } },
  ];
  if (allowed.length) {
    branches.push({
      source: "raven_drive",
      OR: allowed.map((pair) => ({
        emailAccountId: pair.emailAccountId,
        spaceId: pair.spaceId,
      })),
    });
  }
  return { OR: branches };
}

/** The same rule as SQL over the StorageFile alias `f`, for the feed's live rows. */
export const TEAM_SPACE_ACCESS_SQL = Prisma.sql`
  (f."spaceId" IS NULL OR f."source" <> 'raven_drive' OR EXISTS (
    SELECT 1 FROM "orgTeamMember" otm
    JOIN "Member" m ON m.id = otm."memberId"
    JOIN "orgTeam" t ON t.id = otm."teamId"
    WHERE m."emailAccountId" = f."emailAccountId"
      AND t."pdsDriveId" = f."spaceId"
  ))`;

/** The space name shown beside the source label; "Shared Drive" when Google gives none. */
export function storageSpaceLabel(
  source: string,
  spaceId: string | null,
  spaceName: string | null,
): string | null {
  if (!spaceId) return null;
  return spaceName ?? (source === "google" ? "Shared Drive" : null);
}

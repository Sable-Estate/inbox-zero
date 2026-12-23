import prisma from "@/utils/prisma";
import { SafeError } from "@/utils/error";
import { fetchAndCheckIsMember } from "@/utils/organizations/access";
import { hasOrganizationAdminRole } from "@/utils/organizations/roles";

/**
 * Who the caller is for one team. Org membership is checked first, and the team
 * is looked up by organization AND id so a team id from another organization
 * is never found.
 */
export async function getTeamAccess({
  organizationId,
  teamId,
  userId,
}: {
  organizationId: string;
  teamId: string;
  userId: string;
}) {
  const { role } = await fetchAndCheckIsMember({ organizationId, userId });

  const team = await prisma.orgTeam.findFirst({
    where: { id: teamId, organizationId },
  });
  if (!team) throw new SafeError("Team not found");

  const callerMember = await prisma.member.findFirst({
    where: { organizationId, emailAccount: { userId } },
    select: { id: true },
  });
  const membership = callerMember
    ? await prisma.orgTeamMember.findUnique({
        where: {
          teamId_memberId: { teamId: team.id, memberId: callerMember.id },
        },
        select: { role: true },
      })
    : null;

  return {
    team,
    isOrgAdmin: hasOrganizationAdminRole(role),
    teamRole: membership?.role ?? null,
  };
}

export async function requireOrgAdmin({
  organizationId,
  userId,
}: {
  organizationId: string;
  userId: string;
}) {
  const { role } = await fetchAndCheckIsMember({ organizationId, userId });
  if (!hasOrganizationAdminRole(role))
    throw new SafeError("Only organization owners and admins can do this.");
}

export async function requireTeamAdmin(args: {
  organizationId: string;
  teamId: string;
  userId: string;
}) {
  const access = await getTeamAccess(args);
  if (!access.isOrgAdmin)
    throw new SafeError("Only organization owners and admins can do this.");
  return access;
}

export async function requireTeamManager(args: {
  organizationId: string;
  teamId: string;
  userId: string;
}) {
  const access = await getTeamAccess(args);
  if (!access.isOrgAdmin && access.teamRole !== "LEAD")
    throw new SafeError("Only team leads and organization admins can do this.");
  return access;
}

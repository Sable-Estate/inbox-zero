import { NextResponse } from "next/server";
import prisma from "@/utils/prisma";
import { withAuth } from "@/utils/middleware";
import { getTeamAccess } from "@/utils/organizations/team-access";

export type OrganizationTeamResponse = Awaited<ReturnType<typeof getTeam>>;

export const GET = withAuth(
  "organizations/teams/team",
  async (request, { params }) => {
    const { userId } = request.auth;
    const { organizationId, teamId } = await params;
    if (!organizationId || !teamId) {
      return NextResponse.json(
        { error: "Organization ID and team ID are required" },
        { status: 400 },
      );
    }

    const access = await getTeamAccess({ organizationId, teamId, userId });
    if (!access.isOrgAdmin && !access.teamRole) {
      return NextResponse.json({ error: "Team not found" }, { status: 404 });
    }

    return NextResponse.json(await getTeam(access));
  },
);

async function getTeam({
  team,
  isOrgAdmin,
  teamRole,
}: Awaited<ReturnType<typeof getTeamAccess>>) {
  const members = await prisma.orgTeamMember.findMany({
    where: { teamId: team.id },
    select: {
      role: true,
      member: {
        select: {
          id: true,
          emailAccount: { select: { name: true, email: true, image: true } },
        },
      },
    },
    orderBy: { createdAt: "asc" },
  });

  return {
    team: {
      id: team.id,
      name: team.name,
      description: team.description,
      quotaBytes: Number(team.quotaBytes),
      spaceStatus: team.spaceStatus,
      spaceError: isOrgAdmin ? team.spaceError : null,
    },
    canAdmin: isOrgAdmin,
    canManage: isOrgAdmin || teamRole === "LEAD",
    members: members.map(({ role, member }) => ({
      memberId: member.id,
      role,
      name: member.emailAccount.name,
      email: member.emailAccount.email,
      image: member.emailAccount.image,
    })),
  };
}

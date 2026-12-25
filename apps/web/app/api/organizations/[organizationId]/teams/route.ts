import { NextResponse } from "next/server";
import prisma from "@/utils/prisma";
import { withAuth } from "@/utils/middleware";
import { fetchAndCheckIsMember } from "@/utils/organizations/access";
import { hasOrganizationAdminRole } from "@/utils/organizations/roles";

export type OrganizationTeamsResponse = Awaited<ReturnType<typeof getTeams>>;

export const GET = withAuth(
  "organizations/teams",
  async (request, { params }) => {
    const { userId } = request.auth;
    const { organizationId } = await params;
    if (!organizationId) {
      return NextResponse.json(
        { error: "Organization ID is required" },
        { status: 400 },
      );
    }

    const membership = await fetchAndCheckIsMember({ organizationId, userId });
    const result = await getTeams({
      organizationId,
      userId,
      isAdmin: hasOrganizationAdminRole(membership.role),
    });
    return NextResponse.json(result);
  },
);

// Every member sees their own teams; owners and admins see all teams.
async function getTeams({
  organizationId,
  userId,
  isAdmin,
}: {
  organizationId: string;
  userId: string;
  isAdmin: boolean;
}) {
  const teams = await prisma.orgTeam.findMany({
    where: {
      organizationId,
      ...(isAdmin
        ? {}
        : { members: { some: { member: { emailAccount: { userId } } } } }),
    },
    select: {
      id: true,
      name: true,
      description: true,
      quotaBytes: true,
      spaceStatus: true,
      spaceError: true,
      _count: { select: { members: true } },
    },
    orderBy: { name: "asc" },
  });

  return {
    canCreate: isAdmin,
    teams: teams.map(({ quotaBytes, _count, spaceError, ...team }) => ({
      ...team,
      quotaBytes: Number(quotaBytes),
      memberCount: _count.members,
      spaceError: isAdmin ? spaceError : null,
    })),
  };
}

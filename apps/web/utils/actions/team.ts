"use server";

import { actionClientUser } from "@/utils/actions/safe-action";
import {
  addTeamMemberBody,
  createTeamBody,
  removeTeamMemberBody,
  renameTeamBody,
  teamIdBody,
  updateTeamMemberRoleBody,
} from "@/utils/actions/team.validation";
import prisma from "@/utils/prisma";
import { SafeError } from "@/utils/error";
import {
  requireOrgAdmin,
  requireTeamAdmin,
  requireTeamManager,
} from "@/utils/organizations/team-access";
import { getPdsConfig, getTeamQuotaBytes } from "@/utils/mcp/pds";
import { ensureTeamSpace } from "@/utils/mcp/pds-team";
import { slugify } from "@/utils/string";
import type { Logger } from "@/utils/logger";

export const createTeamAction = actionClientUser
  .metadata({ name: "createTeam" })
  .inputSchema(createTeamBody)
  .action(
    async ({
      ctx: { userId, logger },
      parsedInput: { organizationId, name, description },
    }) => {
      await requireOrgAdmin({ organizationId, userId });

      const slug = slugify(name);
      if (!slug) throw new SafeError("Team name needs letters or numbers.");
      const existing = await prisma.orgTeam.findUnique({
        where: { organizationId_slug: { organizationId, slug } },
        select: { id: true },
      });
      if (existing)
        throw new SafeError("A team with that name already exists.");

      const team = await prisma.orgTeam.create({
        data: {
          organizationId,
          name,
          slug,
          description,
          quotaBytes: getTeamQuotaBytes(),
        },
      });
      await provisionSpace(team.id, logger);
      return { id: team.id };
    },
  );

export const renameTeamAction = actionClientUser
  .metadata({ name: "renameTeam" })
  .inputSchema(renameTeamBody)
  .action(
    async ({
      ctx: { userId },
      parsedInput: { organizationId, teamId, name, description },
    }) => {
      const { team } = await requireTeamManager({
        organizationId,
        teamId,
        userId,
      });
      const slug = slugify(name);
      if (!slug) throw new SafeError("Team name needs letters or numbers.");
      if (slug !== team.slug) {
        const clash = await prisma.orgTeam.findUnique({
          where: { organizationId_slug: { organizationId, slug } },
          select: { id: true },
        });
        if (clash) throw new SafeError("A team with that name already exists.");
      }
      return prisma.orgTeam.update({
        where: { id: team.id },
        data: { name, slug, description },
        select: { id: true },
      });
    },
  );

// The Raven Drive space is deliberately left in place: PDS drives are not
// restorable through our client, so deleting a team only removes our record.
export const deleteTeamAction = actionClientUser
  .metadata({ name: "deleteTeam" })
  .inputSchema(teamIdBody)
  .action(async ({ ctx: { userId }, parsedInput }) => {
    const { team } = await requireTeamAdmin({ ...parsedInput, userId });
    if (team.spaceStatus === "PROVISIONING")
      throw new SafeError(
        "This team's space is being set up. Try again in a moment.",
      );
    await prisma.orgTeam.delete({ where: { id: team.id } });
    return { id: team.id };
  });

export const addTeamMemberAction = actionClientUser
  .metadata({ name: "addTeamMember" })
  .inputSchema(addTeamMemberBody)
  .action(async ({ ctx: { userId }, parsedInput }) => {
    const { organizationId, teamId, memberId } = parsedInput;
    const { team } = await requireTeamManager({
      organizationId,
      teamId,
      userId,
    });
    const target = await prisma.member.findFirst({
      where: { id: memberId, organizationId },
      select: { id: true },
    });
    if (!target)
      throw new SafeError("That person is not a member of this organization.");
    const already = await prisma.orgTeamMember.findUnique({
      where: { teamId_memberId: { teamId: team.id, memberId } },
      select: { id: true },
    });
    if (already) throw new SafeError("That person is already on this team.");
    return prisma.orgTeamMember.create({
      data: { teamId: team.id, memberId },
      select: { id: true },
    });
  });

export const removeTeamMemberAction = actionClientUser
  .metadata({ name: "removeTeamMember" })
  .inputSchema(removeTeamMemberBody)
  .action(async ({ ctx: { userId }, parsedInput }) => {
    const { organizationId, teamId, memberId } = parsedInput;
    const { team, isOrgAdmin } = await requireTeamManager({
      organizationId,
      teamId,
      userId,
    });
    const target = await prisma.orgTeamMember.findUnique({
      where: { teamId_memberId: { teamId: team.id, memberId } },
      select: {
        id: true,
        role: true,
        member: { select: { emailAccount: { select: { userId: true } } } },
      },
    });
    if (!target) throw new SafeError("That person is not on this team.");

    if (target.role === "LEAD") {
      const isSelf = target.member.emailAccount.userId === userId;
      if (!isOrgAdmin && !isSelf)
        throw new SafeError("Only organization admins can remove a team lead.");
      const leads = await prisma.orgTeamMember.count({
        where: { teamId: team.id, role: "LEAD" },
      });
      if (isSelf && leads <= 1)
        throw new SafeError(
          "You are the last team lead. Make someone else a lead first.",
        );
    }

    await prisma.orgTeamMember.delete({ where: { id: target.id } });
    return { id: target.id };
  });

export const updateTeamMemberRoleAction = actionClientUser
  .metadata({ name: "updateTeamMemberRole" })
  .inputSchema(updateTeamMemberRoleBody)
  .action(async ({ ctx: { userId }, parsedInput }) => {
    const { organizationId, teamId, memberId, role } = parsedInput;
    const { team } = await requireTeamAdmin({ organizationId, teamId, userId });
    const target = await prisma.orgTeamMember.findUnique({
      where: { teamId_memberId: { teamId: team.id, memberId } },
      select: { id: true },
    });
    if (!target) throw new SafeError("That person is not on this team.");
    return prisma.orgTeamMember.update({
      where: { id: target.id },
      data: { role },
      select: { id: true, role: true },
    });
  });

export const provisionTeamSpaceAction = actionClientUser
  .metadata({ name: "provisionTeamSpace" })
  .inputSchema(teamIdBody)
  .action(async ({ ctx: { userId, logger }, parsedInput }) => {
    const { team } = await requireTeamAdmin({ ...parsedInput, userId });
    if (team.spaceStatus === "READY") return { id: team.id };
    const config = getPdsConfig();
    if (!config)
      throw new SafeError("Raven Drive is not set up on this server.");
    await provisionSpace(team.id, logger);
    return { id: team.id };
  });

async function provisionSpace(teamId: string, logger: Logger) {
  const config = getPdsConfig();
  if (!config) return;

  const team = await prisma.orgTeam.update({
    where: { id: teamId },
    data: { spaceStatus: "PROVISIONING", spaceError: null },
  });
  try {
    const space = await ensureTeamSpace({
      config,
      team,
      quotaBytes: Number(team.quotaBytes),
      onGroupCreated: async (pdsGroupId) => {
        await prisma.orgTeam.update({
          where: { id: teamId },
          data: { pdsGroupId },
        });
      },
    });
    await prisma.orgTeam.update({
      where: { id: teamId },
      data: {
        pdsGroupId: space.groupId,
        pdsDriveId: space.driveId,
        spaceStatus: "READY",
      },
    });
  } catch (error) {
    logger.error("Team space provisioning failed", { teamId, error });
    await prisma.orgTeam.update({
      where: { id: teamId },
      data: {
        spaceStatus: "FAILED",
        spaceError:
          error instanceof Error
            ? error.message.slice(0, 500)
            : "Unknown error",
      },
    });
  }
}

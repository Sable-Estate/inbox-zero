import { beforeEach, describe, expect, it, vi } from "vitest";
import prisma from "@/utils/__mocks__/prisma";
import {
  addTeamMemberAction,
  createTeamAction,
  deleteTeamAction,
  removeTeamMemberAction,
  renameTeamAction,
  updateTeamMemberRoleAction,
} from "./team";

vi.mock("@/utils/prisma");
vi.mock("@/utils/auth", () => ({
  auth: vi.fn(async () => ({
    user: { id: "user-1", email: "user@example.com" },
  })),
}));

const pdsFetch = vi.fn();

const org = "org-1";
const team = {
  id: "team-1",
  organizationId: org,
  name: "Finance",
  slug: "finance",
  spaceStatus: "READY",
  quotaBytes: BigInt(1),
};

// First findFirst is the org membership check, second is the caller's Member row.
function callerIs(orgRole: string | null, teamRole: "LEAD" | "MEMBER" | null) {
  prisma.member.findFirst.mockImplementation((async (args: {
    where: { id?: string };
  }) => {
    if (args.where.id) return { id: args.where.id };
    return orgRole ? { id: "m-caller", role: orgRole } : null;
  }) as never);
  prisma.orgTeam.findFirst.mockResolvedValue(team as never);
  prisma.orgTeamMember.findUnique.mockImplementation((async (args: {
    where: { teamId_memberId: { memberId: string } };
    select?: { member?: unknown };
  }) => {
    if (args.select?.member) return targetRow;
    const memberId = args.where.teamId_memberId.memberId;
    if (memberId === "m-caller") return teamRole ? { role: teamRole } : null;
    return targetRow;
  }) as never);
}
let targetRow: unknown = null;

describe("team actions: refusals", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubGlobal("fetch", pdsFetch);
    targetRow = null;
  });

  it("refuses a non-member before any team logic", async () => {
    callerIs(null, null);
    const result = await deleteTeamAction({
      organizationId: org,
      teamId: team.id,
    });
    expect(result?.serverError).toBe(
      "You are not a member of this organization",
    );
    expect(prisma.orgTeam.findFirst).not.toHaveBeenCalled();
    expect(prisma.orgTeam.delete).not.toHaveBeenCalled();
  });

  it("a MEMBER cannot create a team", async () => {
    callerIs("member", null);
    const result = await createTeamAction({
      organizationId: org,
      name: "Sales",
    });
    expect(result?.serverError).toMatch("owners and admins");
    expect(prisma.orgTeam.create).not.toHaveBeenCalled();
  });

  it("a MEMBER cannot delete a team", async () => {
    callerIs("member", "MEMBER");
    const result = await deleteTeamAction({
      organizationId: org,
      teamId: team.id,
    });
    expect(result?.serverError).toMatch("owners and admins");
    expect(prisma.orgTeam.delete).not.toHaveBeenCalled();
  });

  it("a team LEAD cannot delete a team or promote anyone", async () => {
    callerIs("member", "LEAD");
    const del = await deleteTeamAction({
      organizationId: org,
      teamId: team.id,
    });
    expect(del?.serverError).toMatch("owners and admins");
    const promote = await updateTeamMemberRoleAction({
      organizationId: org,
      teamId: team.id,
      memberId: "m-2",
      role: "LEAD",
    });
    expect(promote?.serverError).toMatch("owners and admins");
    expect(prisma.orgTeamMember.update).not.toHaveBeenCalled();
  });

  it("a MEMBER cannot rename or add people", async () => {
    callerIs("member", "MEMBER");
    const rename = await renameTeamAction({
      organizationId: org,
      teamId: team.id,
      name: "Other",
    });
    expect(rename?.serverError).toMatch("team leads");
    const add = await addTeamMemberAction({
      organizationId: org,
      teamId: team.id,
      memberId: "m-2",
    });
    expect(add?.serverError).toMatch("team leads");
    expect(prisma.orgTeamMember.create).not.toHaveBeenCalled();
  });

  it("an org admin of another team org cannot reach this team by id", async () => {
    callerIs("admin", null);
    prisma.orgTeam.findFirst.mockResolvedValue(null);
    const result = await deleteTeamAction({
      organizationId: "org-2",
      teamId: team.id,
    });
    expect(result?.serverError).toBe("Team not found");
    expect(prisma.orgTeam.findFirst).toHaveBeenCalledWith({
      where: { id: team.id, organizationId: "org-2" },
    });
    expect(prisma.orgTeam.delete).not.toHaveBeenCalled();
  });

  it("a LEAD cannot remove another LEAD", async () => {
    callerIs("member", "LEAD");
    targetRow = {
      id: "tm-2",
      role: "LEAD",
      member: { emailAccount: { userId: "user-2" } },
    };
    const result = await removeTeamMemberAction({
      organizationId: org,
      teamId: team.id,
      memberId: "m-2",
    });
    expect(result?.serverError).toMatch("remove a team lead");
    expect(prisma.orgTeamMember.delete).not.toHaveBeenCalled();
  });

  it("the last LEAD cannot remove themselves", async () => {
    callerIs("member", "LEAD");
    targetRow = {
      id: "tm-1",
      role: "LEAD",
      member: { emailAccount: { userId: "user-1" } },
    };
    prisma.orgTeamMember.count.mockResolvedValue(1);
    const result = await removeTeamMemberAction({
      organizationId: org,
      teamId: team.id,
      memberId: "m-caller",
    });
    expect(result?.serverError).toMatch("last team lead");
    expect(prisma.orgTeamMember.delete).not.toHaveBeenCalled();
  });

  it("cannot add a person from another organization", async () => {
    callerIs("admin", null);
    prisma.member.findFirst.mockImplementation((async (args: {
      where: { id?: string };
    }) => (args.where.id ? null : { id: "m-caller", role: "admin" })) as never);
    const result = await addTeamMemberAction({
      organizationId: org,
      teamId: team.id,
      memberId: "m-other-org",
    });
    expect(result?.serverError).toMatch("not a member of this organization");
    expect(prisma.orgTeamMember.create).not.toHaveBeenCalled();
  });

  it("will not delete a team whose space is being set up", async () => {
    callerIs("owner", null);
    prisma.orgTeam.findFirst.mockResolvedValue({
      ...team,
      spaceStatus: "PROVISIONING",
    } as never);
    const result = await deleteTeamAction({
      organizationId: org,
      teamId: team.id,
    });
    expect(result?.serverError).toMatch("being set up");
    expect(prisma.orgTeam.delete).not.toHaveBeenCalled();
  });
});

describe("team actions: allowed", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubGlobal("fetch", pdsFetch);
    vi.stubEnv("PDS_DOMAIN_ID", "");
    targetRow = null;
  });

  it("an admin creates a team with the default 50 GB limit", async () => {
    callerIs("admin", null);
    prisma.orgTeam.findUnique.mockResolvedValue(null);
    prisma.orgTeam.create.mockResolvedValue({ id: "team-9" } as never);
    const result = await createTeamAction({
      organizationId: org,
      name: "Sales Team",
    });
    expect(result?.data).toEqual({ id: "team-9" });
    expect(prisma.orgTeam.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        slug: "sales-team",
        quotaBytes: 50 * 1024 * 1024 * 1024,
      }),
    });
  });

  it("a LEAD adds a member of the same organization", async () => {
    callerIs("member", "LEAD");
    prisma.orgTeamMember.create.mockResolvedValue({ id: "tm-3" } as never);
    const result = await addTeamMemberAction({
      organizationId: org,
      teamId: team.id,
      memberId: "m-3",
    });
    expect(result?.data).toEqual({ id: "tm-3" });
  });

  it("deleting a team removes only our record and calls no PDS endpoint", async () => {
    callerIs("owner", null);
    prisma.orgTeam.delete.mockResolvedValue({} as never);
    const result = await deleteTeamAction({
      organizationId: org,
      teamId: team.id,
    });
    expect(result?.data).toEqual({ id: team.id });
    expect(prisma.orgTeam.delete).toHaveBeenCalledWith({
      where: { id: team.id },
    });
    expect(pdsFetch).not.toHaveBeenCalled();
  });
});

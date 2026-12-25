import { beforeEach, describe, expect, it, vi } from "vitest";
import prisma from "@/utils/__mocks__/prisma";
import { publishConversationChange } from "@/utils/team-comments/events";
import {
  handleInvitationAction,
  removeMemberAction,
  transferOwnershipAction,
  updateMemberRoleAction,
} from "@/utils/actions/organization";
import { acceptOrganizationInvitation } from "@/utils/organizations/accept-invitation";
import { provisionDriveForUser } from "@/utils/mcp/drive-provisioning";
import { after } from "next/server";

vi.mock("@/utils/prisma");
vi.mock("@/utils/mcp/drive-provisioning", () => ({
  provisionDriveForUser: vi.fn(),
}));
vi.mock("@/utils/team-comments/events", () => ({
  publishConversationChange: vi.fn(),
}));
vi.mock("@/utils/organizations/accept-invitation", () => ({
  acceptOrganizationInvitation: vi.fn(async () => ({ created: false })),
}));
vi.mock("@/utils/posthog", () => ({ posthogCaptureEvent: vi.fn() }));
vi.mock("next/server", async (importOriginal) => ({
  ...(await importOriginal<typeof import("next/server")>()),
  after: vi.fn(),
}));
vi.mock("@/utils/auth", () => ({
  auth: vi.fn(async () => ({
    user: { id: "user-1", email: "admin@example.com" },
  })),
}));

describe("updateMemberRoleAction", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("promotes a member to admin when the caller is an organization admin", async () => {
    prisma.member.findUnique.mockResolvedValue({
      id: "member-1",
      emailAccountId: "email-account-2",
      organizationId: "org-1",
      role: "member",
    } as any);
    prisma.member.findFirst.mockResolvedValue({
      role: "admin",
      emailAccountId: "email-account-1",
    } as any);
    prisma.member.update.mockResolvedValue({
      id: "member-1",
      role: "admin",
    } as any);

    const result = await updateMemberRoleAction({
      memberId: "member-1",
      role: "admin",
    });

    expect(prisma.member.update).toHaveBeenCalledWith({
      where: { id: "member-1" },
      data: { role: "admin" },
      select: { id: true, role: true },
    });
    expect(result?.data).toEqual({
      id: "member-1",
      role: "admin",
    });
  });

  it("prevents callers from changing their own role", async () => {
    prisma.member.findUnique.mockResolvedValue({
      id: "member-1",
      emailAccountId: "email-account-1",
      organizationId: "org-1",
      role: "admin",
    } as any);
    prisma.member.findFirst.mockResolvedValue({
      role: "owner",
      emailAccountId: "email-account-1",
    } as any);

    const result = await updateMemberRoleAction({
      memberId: "member-1",
      role: "member",
    });

    expect(result?.serverError).toBe("You cannot change your own role.");
    expect(prisma.member.update).not.toHaveBeenCalled();
  });

  it("does not allow owners to be reassigned", async () => {
    prisma.member.findUnique.mockResolvedValue({
      id: "member-2",
      emailAccountId: "email-account-2",
      organizationId: "org-1",
      role: "owner",
    } as any);
    prisma.member.findFirst.mockResolvedValue({
      role: "owner",
      emailAccountId: "email-account-1",
    } as any);

    const result = await updateMemberRoleAction({
      memberId: "member-2",
      role: "admin",
    });

    expect(result?.serverError).toBe(
      "Organization owners cannot be reassigned.",
    );
    expect(prisma.member.update).not.toHaveBeenCalled();
  });
});

describe("removeMemberAction", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    prisma.conversation.findMany.mockResolvedValue([]);
  });

  it("deletes the member's org rule copies scoped to the organization, leaving personal rules untouched", async () => {
    prisma.member.findUnique.mockResolvedValue({
      id: "member-2",
      emailAccountId: "email-account-2",
      organizationId: "org-1",
      role: "member",
    } as any);
    prisma.member.findFirst.mockResolvedValue({
      role: "owner",
      emailAccountId: "email-account-1",
      emailAccount: { user: { premium: null } },
    } as any);
    prisma.rule.deleteMany.mockResolvedValue({ count: 2 } as any);
    prisma.member.delete.mockResolvedValue({} as any);
    prisma.conversation.findMany.mockResolvedValue([
      { id: "shared-1" },
    ] as Awaited<ReturnType<typeof prisma.conversation.findMany>>);

    const result = await removeMemberAction({ memberId: "member-2" });

    expect(result?.serverError).toBeUndefined();
    expect(prisma.rule.deleteMany).toHaveBeenCalledWith({
      where: {
        emailAccountId: "email-account-2",
        organizationRule: { organizationId: "org-1" },
      },
    });
    expect(prisma.member.delete).toHaveBeenCalledWith({
      where: { id: "member-2" },
    });
    expect(prisma.conversation.findMany).toHaveBeenCalledWith({
      where: {
        status: "ACTIVE",
        OR: [
          { publisher: { id: "member-2" } },
          {
            participants: {
              some: { member: { id: "member-2" } },
            },
          },
        ],
      },
      select: { id: true },
    });
    expect(publishConversationChange).toHaveBeenCalledTimes(1);
    expect(publishConversationChange).toHaveBeenCalledWith(
      "shared-1",
      expect.anything(),
    );
    expect(
      vi.mocked(publishConversationChange).mock.invocationCallOrder[0],
    ).toBeGreaterThan(prisma.member.delete.mock.invocationCallOrder[0]);
  });

  it("removes a member with no shared conversations without publishing", async () => {
    prisma.member.findUnique.mockResolvedValue({
      id: "member-2",
      emailAccountId: "email-account-2",
      organizationId: "org-1",
      role: "member",
    } as any);
    prisma.member.findFirst.mockResolvedValue({
      role: "owner",
      emailAccountId: "email-account-1",
      emailAccount: { user: { premium: null } },
    } as any);
    prisma.member.delete.mockResolvedValue({} as any);

    const result = await removeMemberAction({ memberId: "member-2" });

    expect(result?.serverError).toBeUndefined();
    expect(prisma.member.delete).toHaveBeenCalledWith({
      where: { id: "member-2" },
    });
    expect(publishConversationChange).not.toHaveBeenCalled();
  });

  it("prevents callers from removing themselves", async () => {
    prisma.member.findUnique.mockResolvedValue({
      id: "member-1",
      emailAccountId: "email-account-1",
      organizationId: "org-1",
      role: "admin",
    } as any);
    prisma.member.findFirst.mockResolvedValue({
      role: "owner",
      emailAccountId: "email-account-1",
    } as any);

    const result = await removeMemberAction({
      memberId: "member-1",
    });

    expect(result?.serverError).toBe(
      "You cannot remove yourself from the organization.",
    );
    expect(prisma.member.delete).not.toHaveBeenCalled();
  });

  it("only lets owners remove other owners", async () => {
    prisma.member.findUnique.mockResolvedValue({
      id: "member-2",
      emailAccountId: "email-account-2",
      organizationId: "org-1",
      role: "owner",
    } as any);
    prisma.member.findFirst.mockResolvedValue({
      role: "admin",
      emailAccountId: "email-account-1",
    } as any);

    const result = await removeMemberAction({
      memberId: "member-2",
    });

    expect(result?.serverError).toBe("Only owners can remove other owners.");
    expect(prisma.member.delete).not.toHaveBeenCalled();
  });
});

describe("leaving an organization and drive access", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    prisma.conversation.findMany.mockResolvedValue([]);
    prisma.member.findUnique.mockResolvedValue({
      id: "member-2",
      emailAccountId: "email-account-2",
      organizationId: "org-1",
      role: "member",
    } as any);
    prisma.emailAccount.findUnique.mockResolvedValue({
      email: "b@example.com",
      user: { id: "person-2" },
    } as any);
  });

  function asAdmin(membershipsLeft: number) {
    prisma.member.findFirst.mockResolvedValueOnce({
      role: "owner",
      emailAccountId: "email-account-1",
      emailAccount: { user: { premium: null } },
    } as any);
    prisma.member.count.mockResolvedValue(membershipsLeft);
  }

  function expectRevoked() {
    for (const model of [
      prisma.session,
      prisma.oauthConsent,
      prisma.oauthRefreshToken,
      prisma.oauthAccessToken,
      prisma.apiKey,
    ])
      expect(model.deleteMany).toHaveBeenCalledWith({
        where: { userId: "person-2" },
      });
  }

  it("removed from the last organisation: signs out, revokes grants and keys, and ends the drive", async () => {
    asAdmin(0);
    const result = await removeMemberAction({ memberId: "member-2" });

    expect(result?.serverError).toBeUndefined();
    expect(prisma.member.delete).toHaveBeenCalledWith({
      where: { id: "member-2" },
    });
    expectRevoked();
    expect(prisma.member.count).toHaveBeenCalledWith({
      where: { emailAccount: { userId: "person-2" } },
    });
    expect(prisma.user.update).toHaveBeenCalledWith({
      where: { id: "person-2" },
      data: { driveLinkEndedAt: expect.any(Date) },
    });
  });

  it("removed from one of two organisations: revokes the same rows but keeps the drive", async () => {
    asAdmin(1);
    const result = await removeMemberAction({ memberId: "member-2" });

    expect(result?.serverError).toBeUndefined();
    expectRevoked();
    expect(prisma.user.update).toHaveBeenCalledWith({
      where: { id: "person-2" },
      data: { driveLinkEndedAt: null },
    });
  });

  it("invited again and accepting gives the drive back", async () => {
    prisma.invitation.findUnique.mockResolvedValue({
      id: "inv-1",
      status: "pending",
      expiresAt: new Date(Date.now() + 60_000),
      email: "b@example.com",
      organizationId: "org-1",
      role: "member",
      inviterId: "email-account-1",
    } as any);
    prisma.emailAccount.findFirst.mockResolvedValue({
      id: "email-account-2",
    } as any);
    prisma.member.findUnique.mockResolvedValue(null);
    prisma.member.count.mockResolvedValue(1);

    const result = await handleInvitationAction({ invitationId: "inv-1" });

    expect(result?.serverError).toBeUndefined();
    expect(prisma.user.update).toHaveBeenCalledWith({
      where: { id: "user-1" },
      data: { driveLinkEndedAt: null },
    });
  });
});

describe("two organisation changes at the same moment", () => {
  // The drive mark is worked out from the saved memberships, so the fake applies
  // each write when its transaction runs, not when the operation is built.
  let memberships: string[];
  let driveLinkEndedAt: Date | null;

  beforeEach(() => {
    vi.clearAllMocks();
    memberships = ["member-2", "member-3"];
    driveLinkEndedAt = null;
    prisma.conversation.findMany.mockResolvedValue([]);
    prisma.emailAccount.findUnique.mockResolvedValue({
      email: "b@example.com",
      user: { id: "person-2" },
    } as any);
    prisma.member.findUnique.mockImplementation((async ({ where }: any) =>
      memberships.includes(where?.id)
        ? {
            id: where.id,
            emailAccountId: "email-account-2",
            organizationId: "org-1",
            role: "member",
          }
        : null) as never);
    prisma.member.findFirst.mockResolvedValue({
      role: "owner",
      emailAccountId: "email-account-1",
      emailAccount: { user: { premium: null } },
    } as any);
    prisma.member.delete.mockImplementation(((args: any) => ({
      // biome-ignore lint/suspicious/noThenProperty: a Prisma operation is lazy, so the fake deletes the row when the transaction runs it
      then: (resolve: (value: unknown) => void) => {
        memberships = memberships.filter((id) => id !== args.where.id);
        resolve({ id: args.where.id });
      },
    })) as never);
    prisma.member.count.mockImplementation(
      async () => memberships.length as never,
    );
    prisma.user.update.mockImplementation((async ({ data }: any) => {
      if ("driveLinkEndedAt" in data) driveLinkEndedAt = data.driveLinkEndedAt;
      return { id: "person-2" };
    }) as never);
    prisma.$transaction.mockImplementation((async (operations: unknown[]) => {
      const results = [];
      for (const operation of operations) results.push(await operation);
      return results;
    }) as never);
  });

  it("two removals at the same moment leave the drive closed", async () => {
    const results = await Promise.all([
      removeMemberAction({ memberId: "member-2" }),
      removeMemberAction({ memberId: "member-3" }),
    ]);

    expect(results.map((result) => result?.serverError)).toEqual([
      undefined,
      undefined,
    ]);
    expect(memberships).toEqual([]);
    expect(driveLinkEndedAt).toBeInstanceOf(Date);
  });

  it("a removal and a re-add at the same moment end with the drive open", async () => {
    memberships = ["member-2"];
    prisma.invitation.findUnique.mockResolvedValue({
      id: "inv-1",
      status: "pending",
      expiresAt: new Date(Date.now() + 60_000),
      email: "b@example.com",
      organizationId: "org-1",
      role: "member",
      inviterId: "email-account-1",
    } as any);
    prisma.emailAccount.findFirst.mockResolvedValue({
      id: "email-account-2",
    } as any);
    vi.mocked(acceptOrganizationInvitation).mockImplementation(async () => {
      memberships = [...memberships, "member-9"];
      return { created: false };
    });

    const results = await Promise.all([
      removeMemberAction({ memberId: "member-2" }),
      handleInvitationAction({ invitationId: "inv-1" }),
    ]);

    expect(results.map((result) => result?.serverError)).toEqual([
      undefined,
      undefined,
    ]);
    expect(memberships).toEqual(["member-9"]);
    expect(driveLinkEndedAt).toBeNull();
    vi.mocked(provisionDriveForUser).mockResolvedValue({ status: "disabled" });
    await Promise.all(vi.mocked(after).mock.calls.map(([work]) => work()));
    expect(provisionDriveForUser).toHaveBeenCalledWith(
      expect.objectContaining({ userId: "user-1" }),
    );
  });
});

describe("transferOwnershipAction", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    prisma.member.update.mockResolvedValue({} as any);
    prisma.$transaction.mockResolvedValue([] as any);
  });

  it("transfers ownership to another member and demotes the caller to admin", async () => {
    prisma.member.findUnique.mockResolvedValue({
      id: "member-2",
      emailAccountId: "email-account-2",
      organizationId: "org-1",
      role: "admin",
    } as any);
    prisma.member.findFirst.mockResolvedValue({
      id: "member-1",
      role: "owner",
      emailAccountId: "email-account-1",
    } as any);

    const result = await transferOwnershipAction({
      organizationId: "org-1",
      memberId: "member-2",
    });

    expect(prisma.$transaction).toHaveBeenCalledWith([
      expect.anything(),
      expect.anything(),
    ]);
    expect(prisma.member.update).toHaveBeenNthCalledWith(1, {
      where: { id: "member-2" },
      data: { role: "owner" },
    });
    expect(prisma.member.update).toHaveBeenNthCalledWith(2, {
      where: { id: "member-1" },
      data: { role: "admin" },
    });
    expect(result?.data).toEqual({ id: "member-2", role: "owner" });
  });

  it("blocks admins from transferring ownership", async () => {
    prisma.member.findUnique.mockResolvedValue({
      id: "member-2",
      emailAccountId: "email-account-2",
      organizationId: "org-1",
      role: "member",
    } as any);
    prisma.member.findFirst.mockResolvedValue(null);

    const result = await transferOwnershipAction({
      organizationId: "org-1",
      memberId: "member-2",
    });

    expect(result?.serverError).toBe(
      "Only organization owners can transfer ownership.",
    );
    expect(prisma.member.update).not.toHaveBeenCalled();
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it("prevents transferring ownership to yourself", async () => {
    prisma.member.findUnique.mockResolvedValue({
      id: "member-1",
      emailAccountId: "email-account-1",
      organizationId: "org-1",
      role: "owner",
    } as any);
    prisma.member.findFirst.mockResolvedValue({
      id: "member-1",
      role: "owner",
      emailAccountId: "email-account-1",
    } as any);

    const result = await transferOwnershipAction({
      organizationId: "org-1",
      memberId: "member-1",
    });

    expect(result?.serverError).toBe("You already own this organization.");
    expect(prisma.member.update).not.toHaveBeenCalled();
  });
});

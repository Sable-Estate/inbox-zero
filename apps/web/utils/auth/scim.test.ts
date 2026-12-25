import { beforeEach, expect, it, vi } from "vitest";
import { assertScimUserActive, getScimOptions } from "@/utils/auth/scim";
import prisma from "@/utils/__mocks__/prisma";
import { assertDriveLinkActive } from "@/utils/mcp/drive-link";
vi.mock("@/utils/prisma");
vi.mock("@/env", () => ({
  env: {
    SCIM_CREDENTIAL_HASH_SECRET:
      "test-scim-credential-secret-with-32-characters",
  },
}));
beforeEach(() => vi.clearAllMocks());

it("links only a reviewed connection and external identity mapping", async () => {
  prisma.scimIdentityLink.findUnique.mockResolvedValue({
    userId: "existing-user",
  } as never);
  const result = await getScimOptions().identity?.resolveUser?.(
    {
      connectionId: "connection",
      provisioningDomainId: "domain",
      resource: {
        externalId: "directory-subject",
        primaryEmail: "same@example.com",
      } as never,
    },
    {} as never,
  );
  expect(result).toEqual({
    action: "link",
    userId: "existing-user",
    profile: "preserve",
  });
  expect(prisma.scimIdentityLink.findUnique).toHaveBeenCalledWith({
    where: {
      connectionId_externalId: {
        connectionId: "connection",
        externalId: "directory-subject",
      },
    },
    select: { userId: true },
  });
});
it("does not link an existing user by email", async () => {
  const result = await getScimOptions().identity?.resolveUser?.(
    {
      connectionId: "connection",
      provisioningDomainId: "domain",
      resource: { primaryEmail: "same@example.com" } as never,
    },
    {} as never,
  );
  expect(result).toEqual({ action: "create" });
  expect(prisma.scimIdentityLink.findUnique).not.toHaveBeenCalled();
});
it("disables future logins and revokes access in one transaction when deprovisioned", async () => {
  prisma.$transaction.mockResolvedValue([] as never);
  await getScimOptions().identity?.reconcileUser?.(
    { userId: "user", active: false, sources: [] },
    {} as never,
  );
  expect(prisma.user.update).toHaveBeenCalledWith({
    where: { id: "user" },
    data: { scimAccessDisabled: true },
  });
  for (const model of [
    prisma.session,
    prisma.oauthConsent,
    prisma.oauthRefreshToken,
    prisma.oauthAccessToken,
    prisma.apiKey,
  ])
    expect(model.deleteMany).toHaveBeenCalledWith({
      where: { userId: "user" },
    });
  expect(driveWrites()).toEqual([]);
  expect(prisma.$transaction).toHaveBeenCalledTimes(1);
});
it("re-enabling clears the disable mark only, so the person can link again", async () => {
  await getScimOptions().identity?.reconcileUser?.(
    { userId: "user", active: true, sources: [] },
    {} as never,
  );
  expect(prisma.user.update).toHaveBeenCalledWith({
    where: { id: "user" },
    data: { scimAccessDisabled: false },
  });
  expect(driveWrites()).toEqual([]);
  expect(prisma.$transaction).not.toHaveBeenCalled();
});
it("a person with no organisation keeps an open drive through disable and re-enable", async () => {
  prisma.$transaction.mockResolvedValue([] as never);
  const reconcile = getScimOptions().identity?.reconcileUser;
  await reconcile?.(
    { userId: "user", active: false, sources: [] },
    {} as never,
  );
  await reconcile?.({ userId: "user", active: true, sources: [] }, {} as never);
  expect(driveWrites()).toEqual([]);
  prisma.user.findUnique.mockResolvedValue({
    driveLinkEndedAt: null,
    scimAccessDisabled: false,
  } as never);
  await expect(assertDriveLinkActive("user")).resolves.toBeUndefined();
});
it("removed by their organisation, then re-enabled without a membership: the drive stays closed", async () => {
  await getScimOptions().identity?.reconcileUser?.(
    { userId: "user", active: true, sources: [] },
    {} as never,
  );
  expect(driveWrites()).toEqual([]);
  prisma.user.findUnique.mockResolvedValue({
    driveLinkEndedAt: new Date(),
    scimAccessDisabled: false,
  } as never);
  await expect(assertDriveLinkActive("user")).rejects.toThrow(
    "Ask an admin to add them back",
  );
});
it("disabled while still a member: the drive refuses, and re-enabling opens it again", async () => {
  prisma.user.findUnique.mockResolvedValue({
    driveLinkEndedAt: null,
    scimAccessDisabled: true,
  } as never);
  await expect(assertDriveLinkActive("user")).rejects.toThrow();

  await getScimOptions().identity?.reconcileUser?.(
    { userId: "user", active: true, sources: [] },
    {} as never,
  );
  prisma.user.findUnique.mockResolvedValue({
    driveLinkEndedAt: null,
    scimAccessDisabled: false,
  } as never);
  await expect(assertDriveLinkActive("user")).resolves.toBeUndefined();
});
it("blocks new sessions for users disabled through SCIM", async () => {
  prisma.user.findUnique.mockResolvedValue({
    scimAccessDisabled: true,
  } as never);
  await expect(assertScimUserActive("user")).rejects.toThrow(
    "Account access was disabled",
  );
});
it("allows sessions for users who are not disabled", async () => {
  prisma.user.findUnique.mockResolvedValue({
    scimAccessDisabled: false,
  } as never);
  await expect(assertScimUserActive("user")).resolves.toBeUndefined();
});

function driveWrites() {
  return prisma.user.update.mock.calls
    .map(
      ([args]) =>
        (args as { data?: Record<string, unknown> } | undefined)?.data,
    )
    .filter((data) => data && "driveLinkEndedAt" in data);
}

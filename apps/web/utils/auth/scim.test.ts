import { beforeEach, expect, it, vi } from "vitest";
import { assertScimUserActive, getScimOptions } from "@/utils/auth/scim";
import prisma from "@/utils/__mocks__/prisma";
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
  expect(prisma.user.update).toHaveBeenCalledWith({
    where: { id: "user" },
    data: { driveLinkEndedAt: expect.any(Date) },
  });
  expect(prisma.$transaction).toHaveBeenCalledTimes(1);
});
it("re-enabling clears the marks so the person can link again", async () => {
  await getScimOptions().identity?.reconcileUser?.(
    { userId: "user", active: true, sources: [] },
    {} as never,
  );
  expect(prisma.user.update).toHaveBeenCalledWith({
    where: { id: "user" },
    data: { scimAccessDisabled: false, driveLinkEndedAt: null },
  });
  expect(prisma.$transaction).not.toHaveBeenCalled();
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

import { beforeEach, describe, expect, it, vi } from "vitest";
import prisma from "@/utils/__mocks__/prisma";
import { checkPermissionsAction } from "./permissions";

vi.mock("@/utils/prisma");
vi.mock("@/utils/auth", () => ({
  auth: vi.fn(async () => ({
    user: { id: "user-1", email: "user@example.com" },
  })),
}));

type FindUnique = Awaited<ReturnType<typeof prisma.emailAccount.findUnique>>;

function mockImapAccount(disconnectedAt: Date | null) {
  prisma.emailAccount.findUnique
    .mockResolvedValueOnce({
      email: "me@example.test",
      account: { userId: "user-1", provider: "imap" },
    } as FindUnique)
    .mockResolvedValueOnce({ account: { disconnectedAt } } as FindUnique);
}

describe("checkPermissionsAction for IMAP", () => {
  beforeEach(() => vi.clearAllMocks());

  it("reports full permissions for a connected mailbox", async () => {
    mockImapAccount(null);
    const result = await checkPermissionsAction("acc-1");
    expect(result?.data).toEqual({
      hasAllPermissions: true,
      hasRefreshToken: true,
    });
  });

  it("reports missing permissions for a disconnected mailbox", async () => {
    mockImapAccount(new Date());
    const result = await checkPermissionsAction("acc-1");
    expect(result?.data?.hasAllPermissions).toBe(false);
  });
});

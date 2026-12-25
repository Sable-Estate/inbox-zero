import { describe, it, expect, vi, beforeEach } from "vitest";
import { handleAccountLinking } from "./account-linking";
import prisma from "@/utils/__mocks__/prisma";
import {
  getMockEmailAccountSelect,
  createTestLogger,
} from "@/__tests__/helpers";

const logger = createTestLogger();

vi.mock("@/env", () => ({
  env: {
    NEXT_PUBLIC_BASE_URL: "http://localhost:3000",
  },
}));
vi.mock("@/utils/prisma");
vi.mock("@/utils/user/orphaned-account");

describe("handleAccountLinking", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    prisma.user.findUnique.mockResolvedValue({ id: "target-user-id" } as any);
  });

  it("should cleanup orphaned account and continue create", async () => {
    const { cleanupOrphanedAccount } = await import(
      "@/utils/user/orphaned-account"
    );
    vi.mocked(cleanupOrphanedAccount).mockResolvedValue();

    const result = await handleAccountLinking({
      existingAccountId: "orphaned-account-id",
      hasEmailAccount: false,
      existingUserId: "orphaned-user-id",
      targetUserId: "target-user-id",
      provider: "google",
      providerEmail: "test@gmail.com",
      logger,
    });

    expect(cleanupOrphanedAccount).toHaveBeenCalledWith(
      "orphaned-account-id",
      logger,
    );
    expect(result).toEqual({ type: "continue_create" });
    expect(prisma.emailAccount.findFirst).not.toHaveBeenCalled();
  });

  it("treats Ana@x.com and ana@x.com as the same mailbox", async () => {
    prisma.emailAccount.findFirst.mockResolvedValue({
      accountId: "account-1",
      userId: "target-user-id",
      account: { provider: "google" },
    } as any);

    const result = await handleAccountLinking({
      existingAccountId: null,
      hasEmailAccount: false,
      existingUserId: null,
      targetUserId: "target-user-id",
      provider: "google",
      providerEmail: "Ana@x.com",
      logger,
    });

    expect(prisma.emailAccount.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { email: { equals: "Ana@x.com", mode: "insensitive" } },
      }),
    );
    expect(result).toEqual({
      type: "update_existing_account",
      existingAccountId: "account-1",
    });
  });

  it("prefers the exact-case mailbox, then the oldest of those that differ only in case", async () => {
    prisma.emailAccount.findUnique.mockResolvedValue({
      accountId: "exact",
      userId: "target-user-id",
      account: { provider: "google" },
    } as any);
    const exact = await handleAccountLinking({
      existingAccountId: null,
      hasEmailAccount: false,
      existingUserId: null,
      targetUserId: "target-user-id",
      provider: "google",
      providerEmail: "Ana@x.com",
      logger,
    });
    expect(exact).toEqual({
      type: "update_existing_account",
      existingAccountId: "exact",
    });
    expect(prisma.emailAccount.findFirst).not.toHaveBeenCalled();

    prisma.emailAccount.findUnique.mockResolvedValue(null);
    prisma.emailAccount.findFirst.mockResolvedValue({
      accountId: "oldest",
      userId: "target-user-id",
      account: { provider: "google" },
    } as any);
    await handleAccountLinking({
      existingAccountId: null,
      hasEmailAccount: false,
      existingUserId: null,
      targetUserId: "target-user-id",
      provider: "google",
      providerEmail: "ANA@x.com",
      logger,
    });
    expect(prisma.emailAccount.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({ orderBy: { createdAt: "asc" } }),
    );
  });

  it("should return continue_create when no existing account", async () => {
    const result = await handleAccountLinking({
      existingAccountId: null,
      hasEmailAccount: false,
      existingUserId: null,
      targetUserId: "target-user-id",
      provider: "google",
      providerEmail: "new@gmail.com",
      logger,
    });

    expect(result).toEqual({ type: "continue_create" });
  });

  it("should return update_tokens when account already linked to self", async () => {
    const result = await handleAccountLinking({
      existingAccountId: "account-id",
      hasEmailAccount: true,
      existingUserId: "same-user-id",
      targetUserId: "same-user-id",
      provider: "google",
      providerEmail: "test@gmail.com",
      logger,
    });

    expect(result).toEqual({
      type: "update_tokens",
      existingAccountId: "account-id",
    });
  });

  it("should return merge when account exists for different user", async () => {
    const result = await handleAccountLinking({
      existingAccountId: "account-id",
      hasEmailAccount: true,
      existingUserId: "different-user-id",
      targetUserId: "target-user-id",
      provider: "google",
      providerEmail: "test@gmail.com",
      logger,
    });

    expect(result).toEqual({
      type: "merge",
      sourceAccountId: "account-id",
      sourceUserId: "different-user-id",
    });
  });

  it("should redirect with account_already_exists when creating an account whose email belongs to a different provider", async () => {
    mockExistingEmailAccount({ provider: "microsoft" });

    const result = await handleAccountLinking({
      existingAccountId: null,
      hasEmailAccount: false,
      existingUserId: null,
      targetUserId: "target-user-id",
      provider: "google",
      providerEmail: "existing@gmail.com",
      logger,
    });

    expect(result.type).toBe("redirect");
    if (result.type === "redirect") {
      const url = new URL(result.response.headers.get("location") || "");
      expect(url.searchParams.get("error")).toBe("account_already_exists");
    }
  });

  it("should redirect with account_already_exists when creating an account whose email belongs to a different user on the same provider", async () => {
    mockExistingEmailAccount();

    const result = await handleAccountLinking({
      existingAccountId: null,
      hasEmailAccount: false,
      existingUserId: null,
      targetUserId: "target-user-id",
      provider: "google",
      providerEmail: "existing@gmail.com",
      logger,
    });

    expect(result.type).toBe("redirect");
    if (result.type === "redirect") {
      const url = new URL(result.response.headers.get("location") || "");
      expect(url.searchParams.get("error")).toBe("account_already_exists");
    }
  });

  it("should update the existing account when the provider account id changed for the same user", async () => {
    mockExistingEmailAccount({ userId: "target-user-id" });

    const result = await handleAccountLinking({
      existingAccountId: null,
      hasEmailAccount: false,
      existingUserId: null,
      targetUserId: "target-user-id",
      provider: "google",
      providerEmail: "existing@gmail.com",
      logger,
    });

    expect(result).toEqual({
      type: "update_existing_account",
      existingAccountId: "existing-account-id",
    });
  });

  it("redirects to logout when the linking session user no longer exists", async () => {
    prisma.user.findUnique.mockResolvedValue(null);

    const result = await handleAccountLinking({
      existingAccountId: null,
      hasEmailAccount: false,
      existingUserId: null,
      targetUserId: "deleted-user-id",
      provider: "google",
      providerEmail: "new@gmail.com",
      logger,
    });

    expect(result.type).toBe("redirect");
    if (result.type === "redirect") {
      expect(result.response.headers.get("location")).toBe(
        "http://localhost:3000/logout",
      );
    }
    expect(prisma.emailAccount.findFirst).not.toHaveBeenCalled();
  });
});

function mockExistingEmailAccount({
  accountId = "existing-account-id",
  email = "existing@gmail.com",
  provider = "google",
  userId = "different-user-id",
}: {
  accountId?: string;
  email?: string;
  provider?: "google" | "microsoft";
  userId?: string;
} = {}) {
  prisma.emailAccount.findFirst.mockResolvedValue({
    ...getMockEmailAccountSelect({
      accountId,
      email,
      userId,
    }),
    account: { provider },
  } as any);
}

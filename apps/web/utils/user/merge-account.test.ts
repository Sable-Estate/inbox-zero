import { describe, it, expect, vi, beforeEach } from "vitest";
import { mergeAccount } from "./merge-account";
import {
  readStoredLink,
  revokeInBackground,
} from "@/utils/crm/salesforce/link";
import prisma from "@/utils/__mocks__/prisma";
import { getMockUserSelect, createTestLogger } from "@/__tests__/helpers";
import { getEmailAccount } from "@/utils/redis/account-validation";
import { redis } from "@/utils/redis";
import { getPremiumTransferOperations } from "@/utils/user/merge-premium";

vi.mock("@/utils/prisma");
vi.mock("@/utils/crm/salesforce/link", () => ({
  readStoredLink: vi.fn(async () => null),
  revokeInBackground: vi.fn(),
}));
vi.mock("@/utils/user/merge-premium");
vi.mock("@/utils/projects/merge", () => ({
  prepareProjectsForMerge: async () => [],
  assertPartialReassignSafe: async () => undefined,
}));
vi.mock("server-only", () => ({}));
vi.mock("@/utils/redis", () => ({
  redis: {
    get: vi.fn(),
    set: vi.fn(),
    del: vi.fn(),
  },
}));

const logger = createTestLogger();
const validationCache = new Map<string, unknown>();

describe("mergeAccount", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    validationCache.clear();
    vi.mocked(redis.get).mockImplementation(
      async (key) => validationCache.get(String(key)) ?? null,
    );
    vi.mocked(redis.set).mockImplementation(async (key, value) => {
      validationCache.set(String(key), value);
      return "OK";
    });
    vi.mocked(redis.del).mockImplementation(async (key) =>
      validationCache.delete(String(key)) ? 1 : 0,
    );
  });

  describe("source user has multiple email accounts", () => {
    it("should reassign account and update source user primary email when moving primary", async () => {
      const sourceUserId = "source-user-id";
      const targetUserId = "target-user-id";
      const accountId = "account-id";

      prisma.emailAccount.findMany.mockResolvedValue([
        {
          id: "email-1",
          email: "primary@test.com",
          accountId,
        },
        {
          id: "email-2",
          email: "secondary@test.com",
          accountId: "other-account",
        },
      ] as any);

      prisma.user.findUnique.mockResolvedValue(
        getMockUserSelect({ email: "primary@test.com" }) as any,
      );

      prisma.account.update.mockResolvedValue({} as any);
      prisma.emailAccount.update.mockResolvedValue({} as any);
      prisma.user.update.mockResolvedValue({} as any);
      prisma.$transaction.mockImplementation((ops) => Promise.resolve(ops));

      const result = await mergeAccount({
        sourceAccountId: accountId,
        sourceUserId,
        targetUserId,
        email: "primary@test.com",
        name: "Test User",
        logger,
      });

      expect(result).toBe("partial_reassign");
      expect(prisma.account.update).toHaveBeenCalledWith({
        where: { id: accountId },
        data: { userId: targetUserId },
      });
      expect(prisma.emailAccount.update).toHaveBeenCalledWith({
        where: { accountId },
        data: {
          userId: targetUserId,
          name: "Test User",
          email: "primary@test.com",
        },
      });
      expect(prisma.user.update).toHaveBeenCalledWith({
        where: { id: sourceUserId },
        data: { email: "secondary@test.com" },
      });
      expect(prisma.user.delete).not.toHaveBeenCalled();
    });

    it("should reassign account without updating primary when moving non-primary", async () => {
      const sourceUserId = "source-user-id";
      const targetUserId = "target-user-id";
      const accountId = "account-id";

      prisma.emailAccount.findMany.mockResolvedValue([
        {
          id: "email-1",
          email: "primary@test.com",
          accountId: "other-account",
        },
        {
          id: "email-2",
          email: "secondary@test.com",
          accountId,
        },
      ] as any);

      prisma.user.findUnique.mockResolvedValue(
        getMockUserSelect({ email: "primary@test.com" }) as any,
      );

      prisma.account.update.mockResolvedValue({} as any);
      prisma.emailAccount.update.mockResolvedValue({} as any);
      prisma.$transaction.mockImplementation((ops) => Promise.resolve(ops));

      const result = await mergeAccount({
        sourceAccountId: accountId,
        sourceUserId,
        targetUserId,
        email: "secondary@test.com",
        name: "Test User",
        logger,
      });

      expect(result).toBe("partial_reassign");
      expect(prisma.account.update).toHaveBeenCalledWith({
        where: { id: accountId },
        data: { userId: targetUserId },
      });
      expect(prisma.emailAccount.update).toHaveBeenCalledWith({
        where: { accountId },
        data: {
          userId: targetUserId,
          name: "Test User",
          email: "secondary@test.com",
        },
      });
      expect(prisma.user.update).not.toHaveBeenCalled();
      expect(prisma.user.delete).not.toHaveBeenCalled();
    });

    it("removes the moved mailbox warning from the surviving source user", async () => {
      const warning = {
        message: "Reconnect moved@example.com",
        timestamp: "now",
      };
      const other = {
        message: "Reconnect other@example.com",
        timestamp: "now",
      };
      prisma.emailAccount.findMany
        .mockResolvedValueOnce([
          { id: "moved", email: "moved@example.com", accountId: "account-id" },
          {
            id: "other",
            email: "other@example.com",
            accountId: "other-account",
          },
        ] as never)
        .mockResolvedValueOnce([
          {
            id: "other",
            email: "other@example.com",
            account: { disconnectedAt: new Date() },
          },
        ] as never);
      const errorMessages = {
        "Account disconnected:moved": warning,
        "Account disconnected:other": other,
      };
      prisma.user.findUnique
        .mockResolvedValueOnce({ email: "other@example.com" } as never)
        .mockResolvedValueOnce({ errorMessages } as never);
      prisma.user.updateMany.mockResolvedValueOnce({ count: 1 });
      prisma.$transaction.mockImplementation((ops) => Promise.resolve(ops));
      await mergeAccount({
        sourceAccountId: "account-id",
        sourceUserId: "source",
        targetUserId: "target",
        name: null,
        email: "moved@example.com",
        logger,
      });
      expect(prisma.user.updateMany).toHaveBeenCalledWith({
        where: { id: "source", errorMessages: { equals: errorMessages } },
        data: { errorMessages: { "Account disconnected:other": other } },
      });
    });
    it("revokes cached access for the source user after a partial reassignment", async () => {
      const sourceUserId = "source-user-id";
      const targetUserId = "target-user-id";
      const accountId = "account-id";
      const emailAccountId = "email-2";

      prisma.emailAccount.findUnique
        .mockResolvedValueOnce({ email: "secondary@test.com" } as any)
        .mockResolvedValueOnce(null);
      prisma.emailAccount.findMany.mockResolvedValue([
        {
          id: "email-1",
          email: "primary@test.com",
          accountId: "other-account",
        },
        {
          id: emailAccountId,
          email: "secondary@test.com",
          accountId,
        },
      ] as any);
      prisma.user.findUnique.mockResolvedValue(
        getMockUserSelect({ email: "primary@test.com" }) as any,
      );
      prisma.account.update.mockResolvedValue({} as any);
      prisma.emailAccount.update.mockResolvedValue({} as any);
      prisma.$transaction.mockImplementation((ops) => Promise.resolve(ops));

      await expect(
        getEmailAccount({ userId: sourceUserId, emailAccountId }),
      ).resolves.toBe("secondary@test.com");

      await mergeAccount({
        sourceAccountId: accountId,
        sourceUserId,
        targetUserId,
        email: "secondary@test.com",
        name: "Test User",
        logger,
      });

      await expect(
        getEmailAccount({ userId: sourceUserId, emailAccountId }),
      ).resolves.toBeNull();
    });
  });

  describe("source user has only one email account", () => {
    it("should do full merge and delete source user", async () => {
      const sourceUserId = "source-user-id";
      const targetUserId = "target-user-id";
      const accountId = "account-id";

      prisma.emailAccount.findMany.mockResolvedValue([
        {
          id: "email-1",
          email: "only@test.com",
          accountId,
        },
      ] as any);

      prisma.user.findUnique.mockResolvedValue(
        getMockUserSelect({ email: "only@test.com" }) as any,
      );

      prisma.account.update.mockResolvedValue({} as any);
      prisma.emailAccount.update.mockResolvedValue({} as any);
      prisma.savedOutput.updateMany.mockResolvedValue({ count: 0 } as any);
      prisma.user.delete.mockResolvedValue({} as any);
      prisma.$transaction.mockImplementation((ops) => Promise.resolve(ops));

      vi.mocked(getPremiumTransferOperations).mockResolvedValue([]);
      const stored = { isSandbox: false, token: "made-up-refresh" };
      vi.mocked(readStoredLink).mockResolvedValueOnce(stored);

      const result = await mergeAccount({
        sourceAccountId: accountId,
        sourceUserId,
        targetUserId,
        email: "only@test.com",
        name: "Test User",
        logger,
      });

      expect(result).toBe("full_merge");
      expect(readStoredLink).toHaveBeenCalledWith(sourceUserId);
      expect(revokeInBackground).toHaveBeenCalledWith(stored);
      expect(prisma.savedOutput.updateMany).toHaveBeenCalledWith({
        where: { userId: sourceUserId },
        data: { userId: targetUserId },
      });
      expect(getPremiumTransferOperations).toHaveBeenCalledWith({
        sourceUserId,
        targetUserId,
        logger,
      });
      expect(prisma.account.update).toHaveBeenCalledWith({
        where: { id: accountId },
        data: { userId: targetUserId },
      });
      expect(prisma.emailAccount.update).toHaveBeenCalledWith({
        where: { accountId },
        data: {
          userId: targetUserId,
          name: "Test User",
          email: "only@test.com",
        },
      });
      expect(prisma.user.delete).toHaveBeenCalledWith({
        where: {
          id: sourceUserId,
          accounts: { none: {} },
          emailAccounts: { none: {} },
        },
      });
    });

    it("revokes cached access for the source user after a full merge", async () => {
      const sourceUserId = "source-user-id";
      const targetUserId = "target-user-id";
      const accountId = "account-id";
      const emailAccountId = "email-1";

      prisma.emailAccount.findUnique
        .mockResolvedValueOnce({ email: "only@test.com" } as any)
        .mockResolvedValueOnce(null);
      prisma.emailAccount.findMany.mockResolvedValue([
        {
          id: emailAccountId,
          email: "only@test.com",
          accountId,
        },
      ] as any);
      prisma.user.findUnique.mockResolvedValue(
        getMockUserSelect({ email: "only@test.com" }) as any,
      );
      prisma.account.update.mockResolvedValue({} as any);
      prisma.emailAccount.update.mockResolvedValue({} as any);
      prisma.user.delete.mockResolvedValue({} as any);
      prisma.$transaction.mockImplementation((ops) => Promise.resolve(ops));

      vi.mocked(getPremiumTransferOperations).mockResolvedValue([]);

      await expect(
        getEmailAccount({ userId: sourceUserId, emailAccountId }),
      ).resolves.toBe("only@test.com");

      await mergeAccount({
        sourceAccountId: accountId,
        sourceUserId,
        targetUserId,
        email: "only@test.com",
        name: "Test User",
        logger,
      });

      await expect(
        getEmailAccount({ userId: sourceUserId, emailAccountId }),
      ).resolves.toBeNull();
    });
  });

  describe("short ids move with their things", () => {
    const sqlOf = (arg: unknown): string => {
      if (arg && typeof arg === "object") {
        const o = arg as { raw?: string[]; sql?: string; values?: unknown[] };
        if (Array.isArray(o.raw)) return o.raw.join("?");
        if (typeof o.sql === "string") {
          return `${o.sql} ${(o.values ?? []).map(sqlOf).join(" ")}`;
        }
      }
      return String(arg);
    };
    const rawSql = () =>
      vi
        .mocked(prisma.$executeRaw)
        .mock.calls.map((call) => call.map(sqlOf).join(" "))
        .join("\n");

    const setupPartial = (movedIsPrimary: boolean) => {
      const accountId = "account-id";
      const moved = {
        id: "moved",
        email: "moved@test.com",
        accountId,
      };
      const other = {
        id: "other",
        email: "other@test.com",
        accountId: "other-account",
      };
      prisma.emailAccount.findMany.mockResolvedValue(
        (movedIsPrimary ? [moved, other] : [other, moved]) as any,
      );
      prisma.user.findUnique.mockResolvedValue(
        getMockUserSelect({
          email: movedIsPrimary ? "moved@test.com" : "other@test.com",
        }) as any,
      );
      prisma.account.update.mockResolvedValue({} as any);
      prisma.emailAccount.update.mockResolvedValue({} as any);
      prisma.user.update.mockResolvedValue({} as any);
      prisma.$transaction.mockImplementation((ops) => Promise.resolve(ops));
      return { accountId, movedEmailAccountId: moved.id };
    };

    it("a partial move of a non-primary mailbox moves that mailbox's rule ids", async () => {
      const { accountId, movedEmailAccountId } = setupPartial(false);
      const result = await mergeAccount({
        sourceAccountId: accountId,
        sourceUserId: "source",
        targetUserId: "target",
        email: "moved@test.com",
        name: null,
        logger,
      });
      expect(result).toBe("partial_reassign");
      const sql = rawSql();
      expect(sql).toContain('UPDATE "Ref"');
      expect(sql).toContain("kind = 'rule'");
      // Scoped to the moved mailbox's rules, not every rule of the source.
      expect(sql).toContain('"emailAccountId"');
      expect(
        vi
          .mocked(prisma.$executeRaw)
          .mock.calls.some((call) => call.includes(movedEmailAccountId)),
      ).toBe(true);
    });

    it("a partial move of the primary mailbox also moves the rule ids", async () => {
      const { accountId } = setupPartial(true);
      const result = await mergeAccount({
        sourceAccountId: accountId,
        sourceUserId: "source",
        targetUserId: "target",
        email: "moved@test.com",
        name: null,
        logger,
      });
      expect(result).toBe("partial_reassign");
      expect(prisma.user.update).toHaveBeenCalled();
      const sql = rawSql();
      expect(sql).toContain('UPDATE "Ref"');
      expect(sql).toContain("kind = 'rule'");
    });

    it("a full merge moves every id, aliases the dropped copy and takes over its id", async () => {
      const accountId = "account-id";
      prisma.emailAccount.findMany.mockResolvedValue([
        { id: "email-1", email: "only@test.com", accountId },
      ] as any);
      prisma.user.findUnique.mockResolvedValue(
        getMockUserSelect({ email: "only@test.com" }) as any,
      );
      prisma.account.update.mockResolvedValue({} as any);
      prisma.emailAccount.update.mockResolvedValue({} as any);
      prisma.savedOutput.updateMany.mockResolvedValue({ count: 0 } as any);
      prisma.user.delete.mockResolvedValue({} as any);
      prisma.$transaction.mockImplementation((ops) => Promise.resolve(ops));
      vi.mocked(getPremiumTransferOperations).mockResolvedValue([]);

      const result = await mergeAccount({
        sourceAccountId: accountId,
        sourceUserId: "source",
        targetUserId: "target",
        email: "only@test.com",
        name: null,
        logger,
      });
      expect(result).toBe("full_merge");
      const sql = rawSql();
      // Id-less rows of both duplicate copies go first.
      expect(sql).toContain('"shortId" IS NULL');
      // The dropped copy's ids become aliases of the survivor, or are taken over.
      expect(sql).toContain("survivor_id");
      expect(sql).toContain("dropped_id");
      expect(sql).toContain('"alias" = true');
      // A moved row whose id the target already holds is dropped.
      expect(sql).toContain('DELETE FROM "Ref"');
      // All remaining rows move to the surviving user.
      expect(sql).toContain('UPDATE "Ref" SET "userId"');
    });
  });
});

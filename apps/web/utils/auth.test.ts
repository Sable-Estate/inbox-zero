import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { MailSplitFilterKind } from "@/generated/prisma/enums";
import type { Account } from "better-auth";
import { setSessionCookie } from "better-auth/cookies";
import { cookies } from "next/headers";
import { env } from "@/env";
import { createReferral } from "@/utils/referral/referral-code";
import { captureException, SafeError } from "@/utils/error";
import { saveTokens } from "@/utils/auth/save-tokens";
import { createOutlookClient } from "@/utils/outlook/client";
import { fetchGoogleOpenIdProfile } from "@/utils/gmail/oauth";
import { ensureEmailAccountsWatched } from "@/utils/email/watch-manager";
import {
  betterAuthConfig,
  handleLinkAccount,
  handleReferralOnSignUp,
} from "@/utils/auth";
import prisma from "@/utils/__mocks__/prisma";
import { clearAccountDisconnectedErrorIfResolved } from "@/utils/error-messages";
import { clearMailboxCache } from "@/utils/redis/mailbox-keys";

const { mockAfter } = vi.hoisted(() => ({
  mockAfter: vi.fn(),
}));

vi.mock("better-auth", () => {
  class APIError extends Error {
    body?: { code?: string; message?: string };

    constructor(_status: string, body?: { code?: string; message?: string }) {
      super(body?.message);
      this.body = body;
    }

    static from(status: string, body?: { code?: string; message?: string }) {
      return new APIError(status, body);
    }
  }

  return {
    APIError,
    betterAuth: vi.fn((options: unknown) => ({
      api: {
        getSession: vi.fn(),
      },
      options,
    })),
  };
});
vi.mock("@/utils/prisma");
vi.mock("@/utils/redis/mailbox-keys", () => ({ clearMailboxCache: vi.fn() }));
vi.mock("better-auth/cookies", async (importActual) => ({
  ...(await importActual<typeof import("better-auth/cookies")>()),
  setSessionCookie: vi.fn(),
}));
vi.mock("@/utils/redis/account-validation", () => ({
  invalidateAccountValidation: vi.fn(),
}));
vi.mock("@/utils/error-messages", () => ({
  addUserErrorMessage: vi.fn().mockResolvedValue(undefined),
  clearAccountDisconnectedErrorIfResolved: vi.fn().mockResolvedValue(undefined),
  ErrorType: {
    ACCOUNT_DISCONNECTED: "Account disconnected",
  },
}));
vi.mock("@googleapis/people", () => ({
  people: vi.fn(),
}));
vi.mock("@googleapis/gmail", () => ({
  auth: {
    OAuth2: vi.fn(),
  },
}));
vi.mock("@/utils/outlook/client", () => ({
  createOutlookClient: vi.fn(),
}));
vi.mock("@/utils/gmail/oauth", async (importActual) => ({
  ...(await importActual<typeof import("@/utils/gmail/oauth")>()),
  fetchGoogleOpenIdProfile: vi.fn(),
}));
vi.mock("@/utils/email/watch-manager", () => ({
  ensureEmailAccountsWatched: vi.fn(),
}));
vi.mock("@/utils/premium/seats", () => ({
  claimPendingPremiumInvite: vi.fn(),
  updateAccountSeats: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("@/utils/encryption", () => ({
  encryptToken: vi.fn((t) => t),
}));

vi.mock("next/headers", () => ({
  cookies: vi.fn(),
}));

vi.mock("next/server", async (importActual) => ({
  ...(await importActual<typeof import("next/server")>()),
  after: mockAfter,
}));

vi.mock("@/utils/referral/referral-code", () => ({
  createReferral: vi.fn(),
}));

vi.mock("@/utils/error", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/utils/error")>()),
  captureException: vi.fn(),
}));

function signUpContext(cookie: string | undefined) {
  return {
    getCookie: vi.fn(() => cookie),
    setCookie: vi.fn(),
    getSignedCookie: vi.fn().mockResolvedValue(null),
    context: {
      secret: "test-secret",
      createAuthCookie: () => ({ name: "marker", attributes: {} }),
    },
  };
}

describe("betterAuthConfig", () => {
  it("enforces application admin access in the configured SSO plugin", async () => {
    const plugin = (betterAuthConfig as any).options.plugins.find(
      (plugin: { id: string }) => plugin.id === "sso",
    );
    const context = {
      path: "/sso/register",
      context: {
        session: { user: { id: "basic-user", email: "basic@example.invalid" } },
      },
    };
    const runHooks = async () => {
      for (const hook of plugin.hooks.before) {
        if (hook.matcher(context)) await hook.handler(context);
      }
    };
    await expect(runHooks()).rejects.toMatchObject({ statusCode: 403 });
  });

  it("does not trust Microsoft for implicit social account linking", () => {
    expect(
      (betterAuthConfig as any).options.account.accountLinking.trustedProviders,
    ).toEqual(["google", "apple"]);
  });

  describe("Raven Drive choice at sign-up", () => {
    const create = (cookie: string | undefined) => {
      const ctx = signUpContext(cookie);
      return {
        ctx,
        result: (
          betterAuthConfig as any
        ).options.databaseHooks.user.create.before(
          { email: "new@example.invalid" },
          ctx,
        ),
      };
    };

    it("declares the field so the insert keeps it", () => {
      expect(
        (betterAuthConfig as any).options.user.additionalFields
          .ravenDriveEnabled,
      ).toMatchObject({ type: "boolean", defaultValue: true, input: false });
    });

    it("new person, switch off: the row is created with the drive off", async () => {
      const { result, ctx } = create("off");
      await expect(result).resolves.toEqual({
        data: { ravenDriveEnabled: false },
      });
      expect(ctx.setCookie).not.toHaveBeenCalled();
    });

    it("the cookie is gone after use: removed once the row is written", async () => {
      const ctx = signUpContext("off");
      await (betterAuthConfig as any).options.databaseHooks.user.create.after(
        { id: "u1", email: "new@example.invalid", name: "New" },
        ctx,
      );
      expect(ctx.setCookie).toHaveBeenCalledWith("raven_drive_choice", "", {
        maxAge: 0,
        path: "/",
      });
    });

    it("company sign-in: a new person created by the POST callback with the cookie gets the drive off", async () => {
      const ctx = {
        ...signUpContext("off"),
        method: "POST",
        path: "/sso/saml2/callback/acme",
      };
      await expect(
        (betterAuthConfig as any).options.databaseHooks.user.create.before(
          { email: "new@example.invalid" },
          ctx,
        ),
      ).resolves.toEqual({ data: { ravenDriveEnabled: false } });
    });

    it("new person, switch untouched: drive", async () => {
      await expect(create(undefined).result).resolves.toBeUndefined();
    });

    it("keeps the inline-image fix together with the choice", async () => {
      const ctx = signUpContext("off");
      await expect(
        (betterAuthConfig as any).options.databaseHooks.user.create.before(
          { email: "new@example.invalid", image: "data:image/png;base64,AA" },
          ctx,
        ),
      ).resolves.toEqual({ data: { image: null, ravenDriveEnabled: false } });
    });
  });

  describe("inline profile photos", () => {
    const userHooks = () =>
      (betterAuthConfig as any).options.databaseHooks.user;

    it.each([
      "data:image/jpeg;base64,AAAA",
      "DATA:image/jpeg;base64,AAAA",
    ])("drops an inline image when a user is created: %s", async (image) => {
      await expect(
        userHooks().create.before({
          email: "user@example.invalid",
          image,
        }),
      ).resolves.toEqual({ data: { image: null } });
    });

    it("drops an inline image when a user is updated", async () => {
      await expect(
        userHooks().update.before({
          image: "data:image/jpeg;base64,AAAA",
        }),
      ).resolves.toEqual({ data: { image: null } });
    });

    it("keeps a remote image url", async () => {
      await expect(
        userHooks().create.before({
          email: "user@example.invalid",
          image: "https://example.invalid/avatar.png",
        }),
      ).resolves.toBeUndefined();
    });
  });
});

describe("handleReferralOnSignUp", () => {
  const mockCookies = vi.mocked(cookies);
  const mockCreateReferral = vi.mocked(createReferral);
  const mockCaptureException = vi.mocked(captureException);

  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("should create referral when referral code cookie exists", async () => {
    const userId = "user123";
    const email = "user@example.com";
    const referralCode = "ABC123";

    mockCookies.mockResolvedValue({
      get: vi.fn().mockReturnValue({ value: referralCode }),
    } as any);

    mockCreateReferral.mockResolvedValue({} as any);

    await handleReferralOnSignUp({ userId, email });

    expect(mockCreateReferral).toHaveBeenCalledWith(userId, referralCode);
  });

  it("should not create referral when no referral code cookie exists", async () => {
    const userId = "user123";
    const email = "user@example.com";

    mockCookies.mockResolvedValue({
      get: vi.fn().mockReturnValue(undefined),
    } as any);

    await handleReferralOnSignUp({ userId, email });

    expect(mockCreateReferral).not.toHaveBeenCalled();
  });

  it("should handle errors gracefully and not throw", async () => {
    const userId = "user123";
    const email = "user@example.com";
    const referralCode = "ABC123";
    const error = new Error("Referral creation failed");

    mockCookies.mockResolvedValue({
      get: vi.fn().mockReturnValue({ value: referralCode }),
    } as any);

    mockCreateReferral.mockRejectedValue(error);

    // Should not throw
    await expect(
      handleReferralOnSignUp({ userId, email }),
    ).resolves.toBeUndefined();

    expect(mockCaptureException).toHaveBeenCalledWith(error, {
      extra: { userId, email, location: "handleReferralOnSignUp" },
    });
  });

  it("does not report an invalid referral code as an error", async () => {
    mockCookies.mockResolvedValue({
      get: vi.fn().mockReturnValue({ value: "ABC123" }),
    } as any);
    mockCreateReferral.mockRejectedValue(
      new SafeError("Invalid referral code"),
    );

    await expect(
      handleReferralOnSignUp({ userId: "user123", email: "user@example.com" }),
    ).resolves.toBeUndefined();

    expect(mockCaptureException).not.toHaveBeenCalled();
  });

  it("should not create referral when referral code cookie has empty value", async () => {
    const userId = "user123";
    const email = "user@example.com";

    mockCookies.mockResolvedValue({
      get: vi.fn().mockReturnValue({ value: "" }),
    } as any);

    await handleReferralOnSignUp({ userId, email });

    expect(mockCreateReferral).not.toHaveBeenCalled();
  });
});

describe("saveTokens", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("clears disconnectedAt and error messages when saving tokens via emailAccountId", async () => {
    prisma.emailAccount.update.mockResolvedValue({ userId: "user_1" } as any);

    await saveTokens({
      emailAccountId: "ea_1",
      tokens: {
        access_token: "new-access",
        refresh_token: "new-refresh",
        expires_at: 123_456_789,
      },
      accountRefreshToken: null,
      provider: "google",
    });

    expect(prisma.emailAccount.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: "ea_1" },
        data: expect.objectContaining({
          account: {
            update: expect.objectContaining({
              disconnectedAt: null,
            }),
          },
        }),
      }),
    );
    expect(clearAccountDisconnectedErrorIfResolved).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: "user_1",
      }),
    );
  });

  it("uses optimistic concurrency when saving refreshed email account tokens", async () => {
    const expectedExpiresAt = 1_700_000_000_000;
    prisma.emailAccount.findUnique.mockResolvedValue({
      userId: "user_1",
    } as any);
    prisma.account.updateMany.mockResolvedValue({ count: 1 } as any);

    const result = await saveTokens({
      emailAccountId: "ea_1",
      tokens: {
        access_token: "new-access",
        refresh_token: "new-refresh",
        expires_at: 123_456_789,
      },
      accountRefreshToken: "old-refresh",
      provider: "google",
      expectedExpiresAt,
    });

    expect(result).toEqual({ status: "saved" });
    expect(prisma.account.updateMany).toHaveBeenCalledWith({
      where: {
        provider: "google",
        emailAccount: { id: "ea_1" },
        expires_at: {
          gte: new Date(expectedExpiresAt),
          lt: new Date(expectedExpiresAt + 1),
        },
      },
      data: expect.objectContaining({
        access_token: "new-access",
        refresh_token: "new-refresh",
        expires_at: new Date(123_456_789_000),
        disconnectedAt: null,
      }),
    });
    expect(prisma.emailAccount.update).not.toHaveBeenCalled();
    expect(clearAccountDisconnectedErrorIfResolved).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: "user_1",
      }),
    );
  });

  it("reports a conflict instead of overwriting newer email account tokens", async () => {
    prisma.emailAccount.findUnique.mockResolvedValue({
      userId: "user_1",
    } as any);
    prisma.account.updateMany.mockResolvedValue({ count: 0 } as any);

    const result = await saveTokens({
      emailAccountId: "ea_1",
      tokens: {
        access_token: "new-access",
        refresh_token: "new-refresh",
        expires_at: 123_456_789,
      },
      accountRefreshToken: "old-refresh",
      provider: "google",
      expectedExpiresAt: 1_700_000_000_000,
    });

    expect(result).toEqual({ status: "conflict" });
    expect(clearAccountDisconnectedErrorIfResolved).not.toHaveBeenCalled();
  });

  it("clears disconnectedAt and error messages when saving tokens via providerAccountId", async () => {
    prisma.account.update.mockResolvedValue({ userId: "user_1" } as any);

    await saveTokens({
      providerAccountId: "pa_1",
      tokens: {
        access_token: "new-access",
        refresh_token: "new-refresh",
        expires_at: 123_456_789,
      },
      accountRefreshToken: null,
      provider: "google",
    });

    expect(prisma.account.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          provider_providerAccountId: {
            provider: "google",
            providerAccountId: "pa_1",
          },
        }),
        data: expect.objectContaining({
          disconnectedAt: null,
        }),
      }),
    );
    expect(clearAccountDisconnectedErrorIfResolved).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: "user_1",
      }),
    );
  });
});

describe("handleLinkAccount", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it.each([
    "/callback/google",
    "/callback/:id",
    "/oauth2/callback/google",
  ])("renames and refreshes the new session on %s", async (path) => {
    mockGoogleProfile();
    prisma.emailAccount.findUnique.mockResolvedValue({
      id: "mailbox",
      email: "old@example.com",
      userId: "user_1",
      accountId: "account_1",
      account: { provider: "google" },
    } as any);
    prisma.user.findUnique.mockImplementation((async ({
      where,
    }: {
      where: { id?: string };
    }) =>
      where.id
        ? ({ email: "old@example.com", name: "Test User", image: null } as any)
        : null) as never);
    prisma.$transaction.mockResolvedValue([{ id: "mailbox" }, {}] as never);
    const context = { path, params: { id: "google" }, context: {} as any };
    const options = (betterAuthConfig as any).options;
    await options.databaseHooks.account.update.after(
      getGoogleAccount(),
      context,
    );
    context.context.newSession = {
      user: { id: "user_1", email: "old@example.com", emailVerified: false },
      session: {},
    };
    await options.hooks.after(context);
    expect(prisma.user.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: { email: "user@example.com", emailVerified: true },
      }),
    );
    expect(setSessionCookie).toHaveBeenCalledWith(
      expect.objectContaining({ path }),
      expect.objectContaining({
        user: expect.objectContaining({
          email: "user@example.com",
          emailVerified: true,
        }),
      }),
    );
  });

  it("does not rename during token refresh", async () => {
    mockGoogleProfile();
    prisma.emailAccount.findUnique.mockResolvedValue({
      id: "mailbox",
      email: "old@example.com",
      userId: "user_1",
      accountId: "account_1",
      account: { provider: "google" },
    } as any);
    prisma.user.findUnique.mockResolvedValue({
      email: "old@example.com",
    } as any);
    prisma.$transaction.mockResolvedValue([{ id: "mailbox" }, {}] as never);
    await (betterAuthConfig as any).options.databaseHooks.account.update.after(
      getGoogleAccount(),
      { path: "/get-access-token", context: {} },
    );
    expect(prisma.user.update).not.toHaveBeenCalled();
    expect(prisma.emailAccount.update).toHaveBeenCalledWith(
      expect.objectContaining({ data: { name: "Test User", image: null } }),
    );
  });

  it("skips auth-only providers without requiring an access token", async () => {
    await expect(
      handleLinkAccount({
        id: "account_1",
        userId: "user_1",
        providerId: "company-saml",
        accessToken: null,
      } as any),
    ).resolves.toBeUndefined();

    expect(prisma.emailAccount.findUnique).not.toHaveBeenCalled();
    expect(prisma.emailAccount.upsert).not.toHaveBeenCalled();
    expect(clearAccountDisconnectedErrorIfResolved).not.toHaveBeenCalled();
  });

  it("still requires an access token for mailbox providers", async () => {
    await expect(
      handleLinkAccount({
        id: "account_1",
        userId: "user_1",
        providerId: "google",
        accessToken: null,
      } as any),
    ).rejects.toThrow("Missing access token during account linking.");

    expect(prisma.emailAccount.findUnique).not.toHaveBeenCalled();
  });

  it("raises a Better Auth error code when the mailbox belongs to another user", async () => {
    vi.mocked(createOutlookClient).mockReturnValue({
      getUserProfile: vi.fn().mockResolvedValue({
        mail: "user@example.com",
        displayName: "Test User",
      }),
      getUserPhoto: vi.fn().mockResolvedValue(null),
    } as any);
    prisma.emailAccount.findUnique
      .mockResolvedValueOnce(null)
      .mockResolvedValue({
        id: "email_account_1",
        userId: "existing_user",
        accountId: "existing_account",
        account: { provider: "microsoft" },
      } as any);

    await expect(
      handleLinkAccount({
        id: "account_1",
        userId: "new_user",
        providerId: "microsoft",
        accessToken: "access_token",
      } as any),
    ).rejects.toMatchObject({
      message: "email_already_linked",
      body: {
        code: "email_already_linked",
        message: "email_already_linked",
      },
    });
  });

  it("reuses the linked mailbox when the provider profile email changes", async () => {
    mockGoogleProfile();
    const mailbox = {
      id: "email_account_1",
      userId: "user_1",
      accountId: "account_1",
      email: "original@example.com",
      account: { provider: "google" },
    };
    prisma.emailAccount.findUnique.mockImplementation(async ({ where }) =>
      where.accountId === mailbox.accountId ? (mailbox as any) : null,
    );
    prisma.user.findUnique.mockResolvedValue({
      email: "original@example.com",
      name: "Test User",
      image: null,
    } as any);
    prisma.emailAccount.update.mockImplementation(({ where }) => {
      if (
        where.id !== mailbox.id ||
        where.userId !== mailbox.userId ||
        where.accountId !== mailbox.accountId
      ) {
        throw new Error("Mailbox ownership changed");
      }
      return Promise.resolve(mailbox) as any;
    });
    prisma.$transaction.mockResolvedValue([mailbox, {}] as never);

    await expect(
      handleLinkAccount(getGoogleAccount()),
    ).resolves.toBeUndefined();

    expect(prisma.emailAccount.upsert).not.toHaveBeenCalled();
    const update = prisma.emailAccount.update.mock.calls[0]?.[0];
    expect(update?.data).not.toHaveProperty("email");
    expect(update?.data).not.toHaveProperty("userId");
    expect(update?.data).not.toHaveProperty("mailSplits");
    expect(clearAccountDisconnectedErrorIfResolved).toHaveBeenCalled();
    expect(mockAfter).toHaveBeenCalledOnce();
  });

  it("rejects a provider account linked to another user despite a changed email", async () => {
    mockGoogleProfile();
    prisma.emailAccount.findUnique.mockImplementation(async ({ where }) =>
      where.accountId === "account_1"
        ? ({
            id: "email_account_1",
            userId: "other_user",
            accountId: "account_1",
            email: "original@example.com",
            account: { provider: "google" },
          } as any)
        : null,
    );

    await expect(handleLinkAccount(getGoogleAccount())).rejects.toMatchObject({
      body: { code: "email_already_linked" },
    });
    expect(prisma.emailAccount.upsert).not.toHaveBeenCalled();
    expect(prisma.emailAccount.update).not.toHaveBeenCalled();
  });

  it("schedules email watch registration after a Google account is linked", async () => {
    mockGoogleProfile();
    prisma.emailAccount.findUnique.mockResolvedValue(null);
    const user = {
      email: "user@example.com",
      name: "Test User",
      image: null,
    };
    prisma.user.findUnique.mockResolvedValue(
      user as Awaited<ReturnType<typeof prisma.user.findUnique>>,
    );
    const transactionResult = [{ id: "email_account_1" }, { id: "account_1" }];
    prisma.$transaction.mockResolvedValue(transactionResult as never);
    vi.mocked(ensureEmailAccountsWatched).mockResolvedValue([]);

    await handleLinkAccount(getGoogleAccount());

    const upsert = prisma.emailAccount.upsert.mock.calls[0]?.[0];
    expect(upsert?.create.mailSplits).toEqual({
      create: [
        {
          name: "All",
          matchAll: true,
          filters: { create: [] },
          order: 0,
        },
        {
          name: "Unread",
          matchAll: true,
          filters: {
            create: [
              { kind: MailSplitFilterKind.UNREAD, value: null, order: 0 },
            ],
          },
          order: 1,
        },
      ],
    });
    expect(upsert?.update).not.toHaveProperty("mailSplits");
    expect(mockAfter).toHaveBeenCalledOnce();
    expect(ensureEmailAccountsWatched).not.toHaveBeenCalled();

    await runScheduledAfterCallback();

    expect(ensureEmailAccountsWatched).toHaveBeenCalledWith({
      userIds: ["user_1"],
      logger: expect.anything(),
    });
  });

  it("resets sync when the same address is backed by another provider account", async () => {
    mockGoogleProfile();
    prisma.emailAccount.findUnique
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({
        id: "email_account_1",
        userId: "user_1",
        accountId: "old_local_account",
        account: { provider: "google", providerAccountId: "old_provider_id" },
      } as any);
    prisma.user.findUnique.mockResolvedValue({
      email: "user@example.com",
    } as any);
    prisma.$transaction.mockResolvedValue([
      { id: "email_account_1" },
      {},
    ] as never);

    await handleLinkAccount(getGoogleAccount());

    const update = prisma.emailAccount.upsert.mock.calls[0]?.[0].update;
    expect(update).toMatchObject({
      lastSyncedHistoryId: null,
      watchEmailsExpirationDate: null,
      watchEmailsSubscriptionId: null,
    });
    expect(update).not.toHaveProperty("rules");
    await mockAfter.mock.calls[0][0]();
    expect(clearMailboxCache).toHaveBeenCalledWith({
      userId: "user_1",
      emailAccountId: "email_account_1",
      email: "user@example.com",
    });
  });

  it("does not reset when only our Account row id changes", async () => {
    mockGoogleProfile();
    prisma.emailAccount.findUnique
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({
        id: "email_account_1",
        userId: "user_1",
        accountId: "old_local_account",
        account: {
          provider: "google",
          providerAccountId: "provider_account_1",
        },
      } as any);
    prisma.user.findUnique.mockResolvedValue({
      email: "user@example.com",
    } as any);
    prisma.$transaction.mockResolvedValue([
      { id: "email_account_1" },
      {},
    ] as never);

    await handleLinkAccount(getGoogleAccount());

    const update = prisma.emailAccount.upsert.mock.calls[0]?.[0].update;
    expect(update).not.toHaveProperty("lastSyncedHistoryId");
    expect(update).not.toHaveProperty("watchEmailsExpirationDate");
    expect(update).not.toHaveProperty("watchEmailsSubscriptionId");
    expect(clearMailboxCache).not.toHaveBeenCalled();
  });

  it("does not reset on a first sign-in", async () => {
    mockGoogleProfile();
    prisma.emailAccount.findUnique.mockResolvedValue(null);
    prisma.user.findUnique.mockResolvedValue({
      email: "user@example.com",
    } as any);
    prisma.$transaction.mockResolvedValue([
      { id: "email_account_1" },
      {},
    ] as never);

    await handleLinkAccount(getGoogleAccount());

    expect(
      prisma.emailAccount.upsert.mock.calls[0]?.[0].update,
    ).not.toHaveProperty("lastSyncedHistoryId");
    expect(clearMailboxCache).not.toHaveBeenCalled();
  });

  it("re-registers email watches after a cross-provider account link", async () => {
    mockGoogleProfile();
    const existingEmailAccount = {
      id: "email_account_1",
      userId: "user_1",
      accountId: "microsoft_account_1",
      account: { provider: "microsoft" },
    };
    prisma.emailAccount.findUnique
      .mockResolvedValueOnce(null)
      .mockResolvedValue(
        existingEmailAccount as Awaited<
          ReturnType<typeof prisma.emailAccount.findUnique>
        >,
      );
    prisma.$transaction.mockResolvedValue([] as never);
    vi.mocked(ensureEmailAccountsWatched).mockResolvedValue([]);

    await handleLinkAccount(getGoogleAccount());

    expect(mockAfter).toHaveBeenCalledOnce();

    await runScheduledAfterCallback();

    expect(ensureEmailAccountsWatched).toHaveBeenCalledWith({
      userIds: ["user_1"],
      logger: expect.anything(),
    });
  });
});

describe("autoJoinOrganization", () => {
  const autoJoinSetting = env.AUTO_JOIN_ORGANIZATION_ENABLED;

  beforeEach(() => {
    vi.clearAllMocks();
    env.AUTO_JOIN_ORGANIZATION_ENABLED = true;
    prisma.$transaction
      .mockResolvedValueOnce([{ id: "email_account_1" }, {}] as never)
      .mockResolvedValueOnce([
        { id: "member_1", createdAt: new Date() },
      ] as never);
    prisma.user.findUnique.mockResolvedValue({
      email: "user@example.com",
      name: "Test User",
      image: null,
    } as any);
    prisma.member.upsert.mockResolvedValue({
      id: "member_1",
      createdAt: new Date(),
    } as never);
  });

  afterEach(() => {
    env.AUTO_JOIN_ORGANIZATION_ENABLED = autoJoinSetting;
  });

  it.each([
    "one.example.com",
    "two.example.com",
  ])("joins a new mailbox to its own organization among two: %s", async (domain) => {
    mockGoogleProfile(domain);
    prisma.organization.findMany.mockResolvedValue([
      organization("org_1", "one.example.com"),
      organization("org_2", "two.example.com"),
    ] as never);

    await handleLinkAccount(getGoogleAccount(domain));

    expect(prisma.member.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        create: expect.objectContaining({
          organizationId: domain === "one.example.com" ? "org_1" : "org_2",
        }),
      }),
    );
    expect(prisma.member.count).not.toHaveBeenCalled();
    expect(prisma.user.update).not.toHaveBeenCalled();
  });

  it("clears the drive attempt time when the join happens", async () => {
    mockGoogleProfile("one.example.com");
    prisma.organization.findMany.mockResolvedValue([
      organization("org_1", "one.example.com"),
    ] as never);

    await handleLinkAccount(getGoogleAccount("one.example.com"));

    expect(prisma.user.updateMany).toHaveBeenCalledWith({
      where: { id: expect.any(String) },
      data: { driveProvisioningAttemptedAt: null },
    });
  });

  it("leaves the drive attempt time alone when no company matches", async () => {
    mockGoogleProfile("one.example.com");
    prisma.organization.findMany.mockResolvedValue([] as never);

    await handleLinkAccount(getGoogleAccount("one.example.com"));

    expect(prisma.member.upsert).not.toHaveBeenCalled();
    expect(prisma.user.updateMany).not.toHaveBeenCalled();
  });

  it("joins through a managed owner mailbox when no SSO domain matches", async () => {
    mockGoogleProfile();
    prisma.organization.findMany.mockResolvedValue([
      {
        id: "org_1",
        SsoProvider: null,
        members: [
          {
            emailAccount: {
              email: "owner@example.com",
              account: {
                provider: "google",
                idToken: makeIdToken({ hd: "example.com" }),
              },
            },
          },
        ],
      },
    ] as never);

    await handleLinkAccount(getGoogleAccount());

    expect(prisma.member.upsert).toHaveBeenCalledOnce();
  });

  it.each([
    { managed: ["org_3"], joined: "org_3" },
    { managed: ["org_1", "org_3"], joined: null },
  ])("looks at every organization with an owner on the domain: $managed", async ({
    managed,
    joined,
  }) => {
    mockGoogleProfile();
    const found = ["org_1", "org_2", "org_3"].map((id) => ({
      id,
      SsoProvider: null,
      members: [
        {
          emailAccount: {
            email: `${id}@example.com`,
            account: {
              provider: "google",
              idToken: makeIdToken(
                managed.includes(id) ? { hd: "example.com" } : {},
              ),
            },
          },
        },
      ],
    }));
    prisma.organization.findMany.mockImplementation(((args?: {
      take?: number;
    }) => Promise.resolve(found.slice(0, args?.take))) as never);

    await handleLinkAccount(getGoogleAccount());

    if (joined) {
      expect(prisma.member.upsert).toHaveBeenCalledWith(
        expect.objectContaining({
          create: expect.objectContaining({ organizationId: joined }),
        }),
      );
    } else {
      expect(prisma.member.upsert).not.toHaveBeenCalled();
    }
  });

  it("does not join gmail.com, including when an owner has a gmail.com mailbox", async () => {
    mockGoogleProfile("gmail.com", false);
    prisma.organization.findMany.mockResolvedValue([
      {
        id: "org_1",
        SsoProvider: null,
        members: [
          {
            emailAccount: {
              email: "owner@gmail.com",
              account: {
                provider: "google",
                idToken: makeIdToken({}),
              },
            },
          },
        ],
      },
    ] as never);

    await handleLinkAccount(getGoogleAccount("gmail.com", false));

    expect(prisma.member.upsert).not.toHaveBeenCalled();
  });

  it("does not join a Google company address without hd", async () => {
    mockGoogleProfile("example.com", false);
    prisma.organization.findMany.mockResolvedValue([
      organization("org_1", "example.com"),
    ] as never);

    await handleLinkAccount(getGoogleAccount("example.com", false));

    expect(prisma.member.upsert).not.toHaveBeenCalled();
  });

  it("does not join a personal Microsoft account with a company address", async () => {
    mockMicrosoftProfile();
    prisma.organization.findMany.mockResolvedValue([
      organization("org_1", "example.com"),
    ] as never);

    await handleLinkAccount(
      getMicrosoftAccount(
        makeIdToken({ tid: "9188040d-6c67-4c5b-b112-36a304b66dad" }),
      ),
    );

    expect(prisma.member.upsert).not.toHaveBeenCalled();
  });

  it("does not join without the newly issued id_token", async () => {
    mockGoogleProfile();
    const account = getGoogleAccount();
    account.idToken = null;

    await handleLinkAccount(account);

    expect(prisma.organization.findMany).not.toHaveBeenCalled();
    expect(prisma.member.upsert).not.toHaveBeenCalled();
  });
});

function mockGoogleProfile(domain = "example.com", hostedDomain = true) {
  vi.mocked(fetchGoogleOpenIdProfile).mockResolvedValue({
    email: `user@${domain}`,
    sub: "provider_account_1",
    name: "Test User",
    email_verified: true,
    ...(hostedDomain ? { hd: domain } : {}),
  });
}

function getGoogleAccount(
  domain = "example.com",
  hostedDomain = true,
): Account {
  return {
    id: "account_1",
    accountId: "provider_account_1",
    userId: "user_1",
    providerId: "google",
    accessToken: "access_token",
    idToken: makeIdToken(hostedDomain ? { hd: domain } : {}),
    createdAt: new Date("2026-01-01T00:00:00Z"),
    updatedAt: new Date("2026-01-01T00:00:00Z"),
  };
}

function getMicrosoftAccount(idToken: string): Account {
  return {
    ...getGoogleAccount(),
    providerId: "microsoft",
    idToken,
  };
}

function mockMicrosoftProfile(domain = "example.com") {
  vi.mocked(createOutlookClient).mockReturnValue({
    getUserProfile: vi.fn().mockResolvedValue({
      mail: `user@${domain}`,
      displayName: "Test User",
    }),
    getUserPhoto: vi.fn().mockResolvedValue(null),
  } as any);
}

function makeIdToken(claims: Record<string, unknown>) {
  const encode = (value: object) =>
    Buffer.from(JSON.stringify(value)).toString("base64url");
  return `${encode({ alg: "none" })}.${encode(claims)}.test-signature`;
}

function organization(id: string, domain: string) {
  return { id, SsoProvider: { domain }, members: [] };
}

async function runScheduledAfterCallback() {
  const callback = mockAfter.mock.calls.at(-1)?.[0];
  expect(callback).toBeTypeOf("function");
  await callback();
}

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createTestLogger } from "@/__tests__/helpers";
import prisma from "@/utils/__mocks__/prisma";
import { cleanupInvalidTokens } from "@/utils/auth/cleanup-invalid-tokens";
import { createEmailProvider } from "@/utils/email/provider";
import { captureException } from "@/utils/error";
import {
  clearWatchErrorsIfResolved,
  mailboxFullErrorKey,
} from "@/utils/error-messages";
import { fetchGoogleOpenIdProfile } from "@/utils/gmail/oauth";
import { logErrorWithDedupe } from "@/utils/log-error-with-dedupe";
import { after } from "next/server";
import {
  lookAtFirstMails,
  startRulesForMailbox,
} from "@/utils/rule/start-rules";
import { acquireOwnedLock } from "@/utils/redis/owned-lock";
import {
  ensureEmailAccountsWatched,
  stopWatchingEmailAccount,
} from "./watch-manager";

vi.mock("@/utils/prisma");

vi.mock("@/utils/error-messages", async (importActual) => ({
  ...(await importActual<typeof import("@/utils/error-messages")>()),
  clearWatchErrorsIfResolved: vi.fn(),
}));

vi.mock("@/utils/auth/cleanup-invalid-tokens", () => ({
  cleanupInvalidTokens: vi.fn(),
}));

vi.mock("@/utils/email/provider", () => ({
  createEmailProvider: vi.fn(),
}));

vi.mock("@/utils/error", async (importActual) => ({
  ...(await importActual<typeof import("@/utils/error")>()),
  captureException: vi.fn(),
}));

vi.mock("@/utils/gmail/oauth", () => ({
  fetchGoogleOpenIdProfile: vi.fn(),
}));

vi.mock("@/utils/redis/account-validation", () => ({
  invalidateAccountValidation: vi.fn(),
}));

// Refuses a second holder, like Redis SET NX.
const heldLocks = vi.hoisted(() => new Map<string, string>());
vi.mock("@/utils/redis/owned-lock", () => ({
  acquireOwnedLock: vi.fn(async ({ key }: { key: string }) => {
    if (heldLocks.has(key)) return null;
    const token = `token-${key}`;
    heldLocks.set(key, token);
    return token;
  }),
  clearOwnedLock: vi.fn(
    async ({ key, lockToken }: { key: string; lockToken: string }) => {
      if (heldLocks.get(key) === lockToken) heldLocks.delete(key);
    },
  ),
}));

vi.mock("@/utils/log-error-with-dedupe", () => ({
  logErrorWithDedupe: vi.fn(),
}));

vi.mock("@/utils/rule/start-rules", () => ({
  startRulesForMailbox: vi.fn(),
  lookAtFirstMails: vi.fn(),
}));

vi.mock("next/server", async (importActual) => ({
  ...(await importActual<typeof import("next/server")>()),
  after: vi.fn(),
}));

vi.mock("@/utils/premium", () => ({
  getPremiumUserFilter: vi.fn(() => ({})),
  getUserTier: vi.fn(() => "PRO"),
  hasAiAccess: vi.fn(() => true),
  premiumEntitlementSelect: {},
}));

const logger = createTestLogger();

describe("ensureEmailAccountsWatched", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.useRealTimers();
    heldLocks.clear();
    vi.mocked(cleanupInvalidTokens).mockResolvedValue(undefined);
    vi.mocked(fetchGoogleOpenIdProfile).mockResolvedValue({
      email: "account@example.com",
      email_verified: true,
      hd: "example.com",
      sub: "google-subject",
    });
  });

  it("cleans up invalid tokens when watch setup reports a detailed invalid_grant error", async () => {
    vi.mocked(prisma.emailAccount.findMany).mockResolvedValue([
      {
        id: "email-account-id",
        email: "account@example.com",
        watchEmailsExpirationDate: new Date(Date.now() + 3_600_000),
        watchEmailsSubscriptionId: null,
        account: {
          provider: "google",
          access_token: "access-token",
          refresh_token: "refresh-token",
          expires_at: Date.now() + 3_600_000,
          disconnectedAt: null,
        },
        user: {
          id: "user-id",
          aiApiKey: null,
          premium: null,
        },
      },
    ] as any);

    vi.mocked(createEmailProvider).mockResolvedValue({
      name: "google",
      getAccessToken: () => "access-token",
      watchEmails: vi
        .fn()
        .mockRejectedValue(
          new Error("invalid_grant: token has been expired or revoked"),
        ),
    } as any);

    const results = await ensureEmailAccountsWatched({
      userIds: null,
      logger,
    });

    expect(cleanupInvalidTokens).toHaveBeenCalledTimes(1);
    expect(cleanupInvalidTokens).toHaveBeenCalledWith(
      expect.objectContaining({
        emailAccountId: "email-account-id",
        reason: "invalid_grant",
      }),
    );
    expect(captureException).not.toHaveBeenCalled();
    expect(results).toEqual([
      {
        emailAccountId: "email-account-id",
        status: "error",
        message: "Failed to set up watch for this account.",
        errorDetails: "invalid_grant: token has been expired or revoked",
      },
    ]);
  });

  it("holds the mailbox lock longer than /api/watch/all may run", async () => {
    vi.mocked(prisma.emailAccount.findMany).mockResolvedValue([
      {
        id: "email-account-id",
        email: "account@example.com",
        watchEmailsExpirationDate: new Date(Date.now() + 3_600_000),
        watchEmailsSubscriptionId: null,
        account: {
          provider: "google",
          access_token: "access-token",
          refresh_token: "refresh-token",
          expires_at: Date.now() + 3_600_000,
          disconnectedAt: null,
        },
        user: { id: "user-id", aiApiKey: null, premium: null },
      },
    ] as any);
    vi.mocked(createEmailProvider).mockResolvedValue({
      name: "google",
      getAccessToken: () => "access-token",
      watchEmails: vi.fn().mockResolvedValue(null),
    } as any);

    await ensureEmailAccountsWatched({ userIds: null, logger });

    const route = readFileSync(
      join(import.meta.dirname, "../../app/api/watch/all/route.ts"),
      "utf8",
    );
    const maxDuration = Number(
      route.match(/export const maxDuration = (\d+)/)?.[1],
    );
    expect(maxDuration).toBeGreaterThan(0);
    const { processingTtlSeconds } = vi.mocked(acquireOwnedLock).mock
      .calls[0][0] as { processingTtlSeconds: number };
    expect(processingTtlSeconds).toBeGreaterThan(maxDuration);
  });

  it("starts the rules of mailboxes without them and keeps the watch result when that fails", async () => {
    vi.mocked(prisma.emailAccount.findMany).mockResolvedValue([
      {
        id: "email-account-id",
        email: "account@example.com",
        watchEmailsExpirationDate: new Date(Date.now() + 3_600_000),
        account: {
          provider: "google",
          access_token: "access-token",
          refresh_token: "refresh-token",
        },
        user: { id: "user-id", aiApiKey: null, premium: null },
      },
    ] as any);
    vi.mocked(createEmailProvider).mockResolvedValue({
      name: "google",
      getAccessToken: () => "access-token",
      watchEmails: vi.fn().mockResolvedValue(null),
    } as any);
    vi.mocked(startRulesForMailbox).mockRejectedValue(new Error("down"));

    const results = await ensureEmailAccountsWatched({
      userIds: ["user-id"],
      logger,
    });

    expect(startRulesForMailbox).toHaveBeenCalledWith(
      expect.objectContaining({
        emailAccountId: "email-account-id",
        provider: "google",
      }),
    );
    expect(results).toHaveLength(1);
    expect(results[0]).toMatchObject({ status: "error" });
  });

  it("gives up on a start that hangs after 60 seconds and goes on with the next mailbox", async () => {
    vi.useFakeTimers();
    try {
      const mailbox = (id: string) => ({
        id,
        account: { provider: "google" },
        user: { aiApiKey: null, premium: null },
      });
      vi.mocked(prisma.emailAccount.findMany)
        .mockResolvedValueOnce([] as any)
        .mockResolvedValueOnce([mailbox("hangs"), mailbox("fine")] as any);

      let hungSignal: AbortSignal | undefined;
      vi.mocked(startRulesForMailbox).mockImplementation(
        async ({ emailAccountId, signal }) => {
          if (emailAccountId === "fine") return "already-started";
          hungSignal = signal;
          return new Promise(() => {});
        },
      );

      const watching = ensureEmailAccountsWatched({
        userIds: ["user-id"],
        logger,
      });
      await vi.advanceTimersByTimeAsync(60_000);
      await watching;

      expect(startRulesForMailbox).toHaveBeenCalledTimes(2);
      expect(hungSignal?.aborted).toBe(true);
      expect(lookAtFirstMails).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
      vi.mocked(startRulesForMailbox).mockReset();
    }
  });

  it.each([
    {
      name: "Gmail is disabled for the account",
      error: createGmailApiError({
        status: 400,
        reason: "failedPrecondition",
        message: "Mail service not enabled",
      }),
    },
    {
      name: "Google has a transient server error",
      error: createGmailApiError({
        status: 500,
        reason: "backendError",
        message: "Internal error encountered.",
      }),
    },
    {
      name: "another push client still holds the Gmail watch",
      error: createGmailApiError({
        status: 400,
        reason: "failedPrecondition",
        message:
          "Only one user push notification client allowed per developer (call /stop then try again)",
      }),
    },
  ])("warns without reporting to Sentry when $name", async ({ error }) => {
    vi.mocked(prisma.emailAccount.findMany).mockResolvedValue([
      getWatchedEmailAccount({
        watchEmailsExpirationDate: new Date(Date.now() + 3_600_000),
      }),
    ] as any);
    vi.mocked(createEmailProvider).mockResolvedValue({
      name: "google",
      getAccessToken: () => "access-token",
      watchEmails: vi.fn().mockRejectedValue(error),
    } as any);

    const results = await ensureEmailAccountsWatched({ userIds: null, logger });

    expect(captureException).not.toHaveBeenCalled();
    expect(logErrorWithDedupe).toHaveBeenCalledWith(
      expect.objectContaining({ level: "warn" }),
    );
    expect(results).toEqual([
      expect.objectContaining({ status: "error", errorDetails: error.message }),
    ]);
  });

  it("reports unexpected watch failures to Sentry", async () => {
    const error = new Error("Unexpected watch failure");
    vi.mocked(prisma.emailAccount.findMany).mockResolvedValue([
      getWatchedEmailAccount({
        watchEmailsExpirationDate: new Date(Date.now() + 3_600_000),
      }),
    ] as any);
    vi.mocked(createEmailProvider).mockResolvedValue({
      name: "google",
      getAccessToken: () => "access-token",
      watchEmails: vi.fn().mockRejectedValue(error),
    } as any);

    await ensureEmailAccountsWatched({ userIds: null, logger });

    expect(captureException).toHaveBeenCalledWith(error, {
      emailAccountId: "email-account-id",
    });
    expect(logErrorWithDedupe).toHaveBeenCalledWith(
      expect.objectContaining({ level: "error" }),
    );
  });

  it("clears the watch lapsed error after re-establishing a lapsed watch", async () => {
    vi.mocked(prisma.emailAccount.findMany).mockResolvedValue([
      getWatchedEmailAccount({
        watchEmailsExpirationDate: new Date(Date.now() - 3_600_000),
      }),
    ] as any);

    vi.mocked(createEmailProvider).mockResolvedValue({
      name: "google",
      getAccessToken: () => "access-token",
      watchEmails: vi.fn().mockResolvedValue({
        expirationDate: new Date(Date.now() + 3_600_000),
      }),
    } as any);

    const results = await ensureEmailAccountsWatched({
      userIds: null,
      logger,
    });

    expect(results).toEqual([
      expect.objectContaining({
        emailAccountId: "email-account-id",
        status: "success",
      }),
    ]);
    expect(clearWatchErrorsIfResolved).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: "user-id",
        emailAccountId: "email-account-id",
      }),
    );
  });

  it.each([
    { name: "5 hours ago", endedAgo: 5 * 3_600_000, position: "1000", asks: 5 },
    { name: "at an unknown time", endedAgo: null, position: "1000", asks: 24 },
    { name: "never, a first link", endedAgo: null, position: null, asks: null },
    { name: "not yet", endedAgo: -3_600_000, position: "1000", asks: null },
  ])("asks for a mail check when the old watch ended: $name", async ({
    endedAgo,
    position,
    asks,
  }) => {
    vi.useFakeTimers({ now: Date.UTC(2026, 0, 1, 12), toFake: ["Date"] });
    vi.mocked(prisma.emailAccount.findMany).mockResolvedValue([
      {
        ...getWatchedEmailAccount({
          watchEmailsExpirationDate:
            endedAgo === null ? null : new Date(Date.now() - endedAgo),
        }),
        lastSyncedHistoryId: position,
      },
    ] as any);
    vi.mocked(prisma.executedRule.findFirst).mockResolvedValue(null);
    vi.mocked(createEmailProvider).mockResolvedValue({
      name: "google",
      getAccessToken: () => "access-token",
      watchEmails: vi.fn().mockResolvedValue({
        expirationDate: new Date(Date.now() + 3_600_000),
      }),
    } as any);
    const request = vi
      .spyOn(prisma, "$executeRaw")
      .mockResolvedValue(1 as never);

    await ensureEmailAccountsWatched({ userIds: null, logger });

    expect(prisma.emailAccount.update).toHaveBeenCalled();
    if (asks === null) {
      expect(request).not.toHaveBeenCalled();
      return;
    }
    const asked = new Date(Date.now() - asks * 3_600_000).toISOString();
    expect(JSON.stringify(request.mock.calls)).toContain(asked);
    expect(request.mock.invocationCallOrder[0]).toBeLessThan(
      vi.mocked(prisma.emailAccount.update).mock.invocationCallOrder[0],
    );
  });

  it("asks nothing while the new watch can't be started", async () => {
    vi.mocked(prisma.emailAccount.findMany).mockResolvedValue([
      getWatchedEmailAccount({
        watchEmailsExpirationDate: new Date(Date.now() - 3_600_000),
      }),
    ] as any);
    vi.mocked(createEmailProvider).mockResolvedValue({
      name: "google",
      getAccessToken: () => "access-token",
      watchEmails: vi.fn().mockRejectedValue(new Error("Backend error")),
    } as any);

    await ensureEmailAccountsWatched({ userIds: null, logger });

    expect(prisma.$executeRaw).not.toHaveBeenCalled();
    expect(prisma.emailAccount.update).not.toHaveBeenCalled();
  });

  it("does not touch the watch lapsed error when the watch was already healthy", async () => {
    vi.mocked(prisma.emailAccount.findMany).mockResolvedValue([
      getWatchedEmailAccount({
        watchEmailsExpirationDate: new Date(Date.now() + 3_600_000),
      }),
    ] as any);

    vi.mocked(createEmailProvider).mockResolvedValue({
      name: "google",
      getAccessToken: () => "access-token",
      watchEmails: vi.fn().mockResolvedValue({
        expirationDate: new Date(Date.now() + 3_600_000),
      }),
    } as any);

    await ensureEmailAccountsWatched({ userIds: null, logger });

    expect(clearWatchErrorsIfResolved).not.toHaveBeenCalled();
  });

  it("two runs at once renew each mailbox's watch once", async () => {
    vi.mocked(prisma.emailAccount.findMany).mockResolvedValue([
      getWatchedEmailAccount({
        watchEmailsExpirationDate: new Date(Date.now() + 3_600_000),
      }),
    ] as any);
    const watchEmails = vi.fn(async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
      return { expirationDate: new Date(Date.now() + 3_600_000) };
    });
    vi.mocked(createEmailProvider).mockResolvedValue({
      name: "google",
      getAccessToken: () => "access-token",
      watchEmails,
    } as any);

    await Promise.all([
      ensureEmailAccountsWatched({ userIds: null, logger }),
      ensureEmailAccountsWatched({ userIds: null, logger }),
    ]);

    expect(watchEmails).toHaveBeenCalledTimes(1);
    expect(heldLocks.size).toBe(0);

    await ensureEmailAccountsWatched({ userIds: null, logger });
    expect(watchEmails).toHaveBeenCalledTimes(2);
  });

  it("clears the mailbox full banner after a healthy watch renewal", async () => {
    const emailAccount = getWatchedEmailAccount({
      watchEmailsExpirationDate: new Date(Date.now() + 3_600_000),
    });
    emailAccount.user.errorMessages = {
      [mailboxFullErrorKey("email-account-id")]: {
        message: "Mailbox full",
        timestamp: new Date().toISOString(),
      },
    };
    vi.mocked(prisma.emailAccount.findMany).mockResolvedValue([
      emailAccount,
    ] as any);

    vi.mocked(createEmailProvider).mockResolvedValue({
      name: "google",
      getAccessToken: () => "access-token",
      watchEmails: vi.fn().mockResolvedValue({
        expirationDate: new Date(Date.now() + 3_600_000),
      }),
    } as any);

    await ensureEmailAccountsWatched({ userIds: null, logger });

    expect(clearWatchErrorsIfResolved).toHaveBeenCalledWith(
      expect.objectContaining({ emailAccountId: "email-account-id" }),
    );
  });

  it("only queries accounts with missing or expiring watches on cron runs", async () => {
    vi.useFakeTimers({
      now: Date.UTC(2026, 0, 1, 12, 0, 0),
      toFake: ["Date"],
    });
    vi.mocked(prisma.emailAccount.findMany).mockResolvedValue([]);

    await ensureEmailAccountsWatched({ userIds: null, logger });

    expect(prisma.emailAccount.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          OR: [
            { watchEmailsExpirationDate: null },
            {
              watchEmailsExpirationDate: {
                lte: new Date(Date.UTC(2026, 0, 2, 12, 0, 0)),
              },
            },
          ],
        }),
      }),
    );
  });

  it("watches targeted users immediately regardless of watch expiration", async () => {
    vi.mocked(prisma.emailAccount.findMany).mockResolvedValue([]);

    await ensureEmailAccountsWatched({ userIds: ["user-1"], logger });

    const callArg = vi.mocked(prisma.emailAccount.findMany).mock.calls[0]?.[0];
    expect(callArg?.where).toMatchObject({ userId: { in: ["user-1"] } });
    expect(callArg?.where).not.toHaveProperty("OR");
  });

  it("updates a renamed Google mailbox address on watch renewal so webhooks keep matching", async () => {
    vi.mocked(prisma.emailAccount.findMany).mockResolvedValue([
      getWatchedEmailAccount({
        watchEmailsExpirationDate: new Date(Date.now() + 3_600_000),
      }),
    ] as any);
    vi.mocked(createEmailProvider).mockResolvedValue(getGoogleProvider());
    vi.mocked(fetchGoogleOpenIdProfile).mockResolvedValue({
      email: "renamed@example.org",
      email_verified: true,
      hd: "example.org",
      sub: "google-subject",
    });
    prisma.$transaction.mockResolvedValue([]);

    await ensureEmailAccountsWatched({ userIds: null, logger });

    expect(fetchGoogleOpenIdProfile).toHaveBeenCalledTimes(1);
    expect(prisma.emailAccount.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          id: "email-account-id",
          email: "account@example.com",
        }),
        data: expect.objectContaining({ email: "renamed@example.org" }),
      }),
    );
  });

  it("still renews the watch when the mailbox address check fails", async () => {
    vi.mocked(prisma.emailAccount.findMany).mockResolvedValue([
      getWatchedEmailAccount({
        watchEmailsExpirationDate: new Date(Date.now() + 3_600_000),
      }),
    ] as any);
    vi.mocked(createEmailProvider).mockResolvedValue(getGoogleProvider());
    vi.mocked(fetchGoogleOpenIdProfile).mockRejectedValue(
      new Error("Failed to fetch Google profile (500)"),
    );

    const results = await ensureEmailAccountsWatched({ userIds: null, logger });

    expect(fetchGoogleOpenIdProfile).toHaveBeenCalledTimes(1);
    expect(results).toHaveLength(1);
    expect(results[0]?.status).toBe("success");
  });
});

function createGmailApiError({
  status,
  reason,
  message,
}: {
  status: number;
  reason: string;
  message: string;
}) {
  return Object.assign(new Error(message), {
    status,
    code: status,
    errors: [{ message, reason }],
    response: { status, data: { error: { code: status, message } } },
  });
}

function getGoogleProvider() {
  return {
    name: "google",
    getAccessToken: () => "access-token",
    watchEmails: vi.fn().mockResolvedValue({
      expirationDate: new Date(Date.now() + 3_600_000),
    }),
  } as any;
}

function getWatchedEmailAccount({
  watchEmailsExpirationDate,
}: {
  watchEmailsExpirationDate: Date | null;
}) {
  return {
    id: "email-account-id",
    email: "account@example.com",
    userId: "user-id",
    accountId: "account-id",
    watchEmailsExpirationDate,
    watchEmailsSubscriptionId: null,
    account: {
      provider: "google",
      providerAccountId: "google-subject",
      access_token: "access-token",
      refresh_token: "refresh-token",
      expires_at: Date.now() + 3_600_000,
      disconnectedAt: null,
    },
    user: {
      id: "user-id",
      email: "owner@example.com",
      aiApiKey: null,
      errorMessages: null as Record<string, unknown> | null,
      premium: null,
    },
  };
}

describe("stopWatchingEmailAccount", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("stops the provider watch and clears the stored subscription", async () => {
    const unwatchEmails = vi.fn().mockResolvedValue(undefined);
    vi.mocked(createEmailProvider).mockResolvedValue({
      unwatchEmails,
    } as unknown as Awaited<ReturnType<typeof createEmailProvider>>);

    await stopWatchingEmailAccount({
      emailAccountId: "account-1",
      provider: "microsoft",
      subscriptionId: "subscription-1",
      logger,
    });

    expect(unwatchEmails).toHaveBeenCalledWith("subscription-1");
    expect(prisma.emailAccount.updateMany).toHaveBeenCalledWith({
      where: { id: "account-1" },
      data: {
        watchEmailsExpirationDate: null,
        watchEmailsSubscriptionId: null,
      },
    });
  });

  it("does nothing when a revoked token prevents provider creation", async () => {
    vi.mocked(createEmailProvider).mockRejectedValue(
      new Error("invalid_grant"),
    );

    await expect(
      stopWatchingEmailAccount({
        emailAccountId: "account-1",
        provider: "google",
        subscriptionId: null,
        logger,
      }),
    ).resolves.toBeUndefined();
    expect(prisma.emailAccount.updateMany).not.toHaveBeenCalled();
  });
});

describe("first look at new mailboxes", () => {
  let afterCallbacks: Array<() => unknown>;

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(startRulesForMailbox).mockReset();
    vi.mocked(lookAtFirstMails).mockReset();
    vi.mocked(after).mockReset();
    vi.useRealTimers();
    afterCallbacks = [];
    vi.mocked(after).mockImplementation((callback) => {
      afterCallbacks.push(callback as () => unknown);
    });
    vi.mocked(lookAtFirstMails).mockResolvedValue(undefined);
    mockMailboxes({ watched: [], unstarted: [] });
  });

  it("serves a sixth mailbox when five others fail every time", async () => {
    mockMailboxes({
      watched: [],
      unstarted: ["m1", "m2", "m3", "m4", "m5", "m6"],
    });
    vi.mocked(startRulesForMailbox).mockImplementation(
      async ({ emailAccountId }) => {
        if (emailAccountId === "m6") return "started";
        throw new Error("provider is down");
      },
    );

    await ensureEmailAccountsWatched({ userIds: null, logger });
    await Promise.all(afterCallbacks.map((callback) => callback()));

    expect(startRulesForMailbox).toHaveBeenCalledTimes(6);
    expect(lookAtFirstMails).toHaveBeenCalledTimes(1);
    expect(lookAtFirstMails).toHaveBeenCalledWith(
      expect.objectContaining({ emailAccountId: "m6" }),
    );
  });

  it("looks at no more than five mailboxes in one run", async () => {
    mockMailboxes({
      watched: [],
      unstarted: ["m1", "m2", "m3", "m4", "m5", "m6", "m7"],
    });
    vi.mocked(startRulesForMailbox).mockResolvedValue("started");

    await ensureEmailAccountsWatched({ userIds: null, logger });
    await Promise.all(afterCallbacks.map((callback) => callback()));

    expect(startRulesForMailbox).toHaveBeenCalledTimes(5);
    expect(lookAtFirstMails).toHaveBeenCalledTimes(5);
  });

  it("answers before the look is done", async () => {
    mockMailboxes({ watched: [], unstarted: ["m1"] });
    vi.mocked(startRulesForMailbox).mockResolvedValue("started");
    let finishLook: () => void = () => {};
    vi.mocked(lookAtFirstMails).mockReturnValue(
      new Promise<void>((resolve) => {
        finishLook = resolve;
      }),
    );

    await ensureEmailAccountsWatched({ userIds: ["user-id"], logger });

    expect(lookAtFirstMails).not.toHaveBeenCalled();
    expect(afterCallbacks).toHaveLength(1);

    const done = Promise.resolve(afterCallbacks[0]());
    await vi.waitFor(() => expect(lookAtFirstMails).toHaveBeenCalledTimes(1));
    finishLook();
    await done;
  });

  it("gives up on a look that hangs and goes on with the next one", async () => {
    vi.useFakeTimers();
    try {
      mockMailboxes({ watched: [], unstarted: ["m1", "m2"] });
      vi.mocked(startRulesForMailbox).mockResolvedValue("started");
      vi.mocked(lookAtFirstMails).mockImplementation(
        async ({ emailAccountId }) => {
          if (emailAccountId === "m1" || emailAccountId === "m2") {
            if (vi.mocked(lookAtFirstMails).mock.calls.length === 1)
              return new Promise<void>(() => {});
          }
        },
      );

      await ensureEmailAccountsWatched({ userIds: ["user-id"], logger });
      const running = Promise.all(afterCallbacks.map((callback) => callback()));
      await vi.advanceTimersByTimeAsync(4 * 60 * 1000);
      await running;

      expect(lookAtFirstMails).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("gives a look no more than 60 seconds", async () => {
    vi.useFakeTimers();
    try {
      mockMailboxes({ watched: [], unstarted: ["m1", "m2"] });
      vi.mocked(startRulesForMailbox).mockResolvedValue("started");
      vi.mocked(lookAtFirstMails).mockImplementation(async () => {
        if (vi.mocked(lookAtFirstMails).mock.calls.length === 1)
          return new Promise<void>(() => {});
      });

      await ensureEmailAccountsWatched({ userIds: ["user-id"], logger });
      const running = Promise.all(afterCallbacks.map((callback) => callback()));
      await vi.advanceTimersByTimeAsync(61 * 1000);
      await running;

      expect(lookAtFirstMails).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("stops a look at its limit by aborting the signal it was given", async () => {
    vi.useFakeTimers();
    try {
      mockMailboxes({ watched: [], unstarted: ["m1"] });
      vi.mocked(startRulesForMailbox).mockResolvedValue("started");
      let given: AbortSignal | undefined;
      vi.mocked(lookAtFirstMails).mockImplementation(async (input) => {
        given = (input as { signal?: AbortSignal }).signal;
        return new Promise<void>(() => {});
      });

      await ensureEmailAccountsWatched({ userIds: ["user-id"], logger });
      const running = Promise.all(afterCallbacks.map((callback) => callback()));
      await vi.advanceTimersByTimeAsync(61 * 1000);
      await running;

      expect(given).toBeInstanceOf(AbortSignal);
      expect(given?.aborted).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps the watch result when the look fails", async () => {
    mockMailboxes({ watched: ["w1"], unstarted: ["m1"] });
    vi.mocked(createEmailProvider).mockResolvedValue({
      name: "google",
      getAccessToken: () => "access-token",
      watchEmails: vi.fn().mockResolvedValue({
        expirationDate: new Date("2030-01-01T00:00:00Z"),
      }),
    } as any);
    vi.mocked(startRulesForMailbox).mockResolvedValue("started");
    vi.mocked(lookAtFirstMails).mockRejectedValue(new Error("look failed"));

    const results = await ensureEmailAccountsWatched({
      userIds: ["user-id"],
      logger,
    });
    await expect(
      Promise.all(afterCallbacks.map((callback) => callback())),
    ).resolves.toBeDefined();

    expect(results).toEqual([
      expect.objectContaining({ emailAccountId: "w1", status: "success" }),
    ]);
  });

  it("looks last and still returns when after is not available", async () => {
    mockMailboxes({ watched: [], unstarted: ["m1", "m2"] });
    vi.mocked(startRulesForMailbox).mockResolvedValue("started");
    vi.mocked(after).mockImplementation(() => {
      throw new Error("after was called outside a request scope");
    });
    vi.mocked(lookAtFirstMails)
      .mockRejectedValueOnce(new Error("look failed"))
      .mockResolvedValueOnce(undefined);

    await expect(
      ensureEmailAccountsWatched({ userIds: null, logger }),
    ).resolves.toEqual([]);

    expect(lookAtFirstMails).toHaveBeenCalledTimes(2);
  });

  it("gives every mailbox its turn over the hours", async () => {
    const ids = ["m1", "m2", "m3", "m4", "m5", "m6", "m7", "m8"];
    mockMailboxes({ watched: [], unstarted: ids });
    vi.mocked(startRulesForMailbox).mockResolvedValue("started");
    vi.useFakeTimers();
    const served = new Set<string>();

    for (const hour of [0, 5]) {
      vi.setSystemTime(new Date(hour * 3_600_000));
      vi.mocked(lookAtFirstMails).mockClear();
      await ensureEmailAccountsWatched({ userIds: null, logger });
      await Promise.all(afterCallbacks.splice(0).map((callback) => callback()));
      for (const [{ emailAccountId }] of vi.mocked(lookAtFirstMails).mock.calls)
        served.add(emailAccountId);
    }

    expect([...served].sort()).toEqual(ids);
  });

  it("stops taking on mailboxes when the budget is spent", async () => {
    mockMailboxes({ watched: [], unstarted: ["m1", "m2", "m3"] });
    vi.useFakeTimers();
    vi.setSystemTime(new Date(0));
    vi.mocked(startRulesForMailbox).mockImplementation(async () => {
      vi.setSystemTime(Date.now() + 5 * 60 * 1000);
      throw new Error("provider is slow");
    });

    await ensureEmailAccountsWatched({ userIds: null, logger });

    expect(startRulesForMailbox).toHaveBeenCalledTimes(1);
  });

  it("makes no look for a mailbox that was already started", async () => {
    mockMailboxes({ watched: [], unstarted: ["m1", "m2"] });
    vi.mocked(startRulesForMailbox)
      .mockResolvedValueOnce("already-started")
      .mockResolvedValueOnce("has-own-rules");

    await ensureEmailAccountsWatched({ userIds: null, logger });

    expect(afterCallbacks).toHaveLength(0);
    expect(lookAtFirstMails).not.toHaveBeenCalled();
  });
});

function mockMailboxes({
  watched,
  unstarted,
}: {
  watched: string[];
  unstarted: string[];
}) {
  vi.mocked(prisma.emailAccount.findMany).mockImplementation((async (args: {
    where: { startRulesAt?: null };
  }) =>
    args.where.startRulesAt === null
      ? unstarted.map((id) => ({
          id,
          account: { provider: "google" },
          user: { aiApiKey: null, premium: null },
        }))
      : watched.map((id) => ({
          ...getWatchedEmailAccount({
            watchEmailsExpirationDate: new Date(Date.now() + 3_600_000),
          }),
          id,
        }))) as never);
}

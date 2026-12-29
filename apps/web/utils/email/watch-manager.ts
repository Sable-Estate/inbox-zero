import { after } from "next/server";
import prisma from "@/utils/prisma";
import {
  getPremiumUserFilter,
  getUserTier,
  hasAiAccess,
  premiumEntitlementSelect,
} from "@/utils/premium";
import type { Logger } from "@/utils/logger";
import { createEmailProvider } from "@/utils/email/provider";
import { captureException, isInvalidGrantError } from "@/utils/error";
import { cleanupInvalidTokens } from "@/utils/auth/cleanup-invalid-tokens";
import type { EmailProvider } from "@/utils/email/types";
import { requestMailCheckAfterWatchEnded } from "@/utils/mail-work/request";
import { createManagedOutlookSubscription } from "@/utils/outlook/subscription-manager";
import { acquireOwnedLock, clearOwnedLock } from "@/utils/redis/owned-lock";
import {
  isGoogleProvider,
  isMicrosoftProvider,
} from "@/utils/email/provider-types";
import { logErrorWithDedupe } from "@/utils/log-error-with-dedupe";
import {
  clearWatchErrorsIfResolved,
  mailboxFullErrorKey,
} from "@/utils/error-messages";
import { syncGoogleEmailFromProfile } from "@/utils/auth/rename-email";
import { classifyEmailAccountProviderIssue } from "@/utils/email/provider-health";
import {
  extractErrorInfo,
  isExistingGmailPushClientError,
  isRetryableError,
} from "@/utils/gmail/retry";

export type WatchEmailAccountResult =
  | {
      emailAccountId: string;
      status: "success";
      expirationDate: Date;
    }
  | {
      emailAccountId: string;
      status: "error";
      message: string;
      errorDetails?: string;
    };

export async function ensureEmailAccountsWatched({
  userIds,
  logger,
}: {
  userIds: string[] | null;
  logger: Logger;
}): Promise<WatchEmailAccountResult[]> {
  const emailAccounts = await getEmailAccountsToWatch(userIds);
  const results = await watchEmailAccounts(emailAccounts, logger);
  const looks = await startRulesForNewMailboxes({ userIds, logger });
  await scheduleFirstLooks(looks, logger);
  return results;
}

// Looking at the first mails costs AI calls, so each run serves only a few.
// Only mailboxes that were started count: one that fails or is left alone costs
// next to nothing, so it never holds back the mailboxes behind it.
const START_RULES_PER_RUN = 5;

// Starting and looking each stop taking on new mailboxes after this long, so
// the hourly run still reaches what follows it.
const START_RULES_BUDGET_MS = 4 * 60 * 1000;

// One hanging provider call must not hold up the mailboxes behind it: a start
// or a look that takes longer counts as failed.
const START_RULES_TIMEOUT_MS = 60 * 1000;

type FirstLook = { emailAccountId: string; provider: string; logger: Logger };

// Linking and the hourly run both pass here, so a mailbox whose start failed
// is tried again on the next run. It never throws: the watch result stands.
async function startRulesForNewMailboxes({
  userIds,
  logger,
}: {
  userIds: string[] | null;
  logger: Logger;
}): Promise<FirstLook[]> {
  const looks: FirstLook[] = [];

  try {
    const emailAccounts = await prisma.emailAccount.findMany({
      where: {
        startRulesAt: null,
        ...(userIds ? { userId: { in: userIds } } : {}),
        ...getPremiumUserFilter(),
        account: { disconnectedAt: null },
      },
      select: {
        id: true,
        account: { select: { provider: true } },
        user: {
          select: {
            aiApiKey: true,
            premium: { select: premiumEntitlementSelect },
          },
        },
      },
      orderBy: { createdAt: "asc" },
    });

    const withAiAccess = emailAccounts.filter((emailAccount) =>
      hasAiAccess(
        getUserTier(emailAccount.user.premium),
        !!emailAccount.user.aiApiKey,
      ),
    );
    if (!withAiAccess.length) return looks;

    const { startRulesForMailbox } = await loadStartRules();

    // The first mailbox moves on every hour, so mailboxes that are slow to fail
    // cannot use up the budget in front of the same ones each time.
    const turn =
      Math.floor(Date.now() / (60 * 60 * 1000)) % withAiAccess.length;
    const inOrder = [
      ...withAiAccess.slice(turn),
      ...withAiAccess.slice(0, turn),
    ];
    const deadline = Date.now() + START_RULES_BUDGET_MS;

    for (const emailAccount of inOrder) {
      if (looks.length >= START_RULES_PER_RUN || Date.now() > deadline) break;

      const log = logger.with({ emailAccountId: emailAccount.id });
      try {
        const status = await withStartTimeout((signal) =>
          startRulesForMailbox({
            emailAccountId: emailAccount.id,
            provider: emailAccount.account.provider,
            logger: log,
            signal,
          }),
        );
        if (status === "started")
          looks.push({
            emailAccountId: emailAccount.id,
            provider: emailAccount.account.provider,
            logger: log,
          });
      } catch (error) {
        if (error instanceof TimeoutError)
          log.warn("Setting up the starting rules took too long");
        else log.warn("Could not set up the starting rules yet", { error });
      }
    }
  } catch (error) {
    logger.error("Error setting up starting rules", { error });
  }

  return looks;
}

// The look is slow, so it runs after the answer. Outside a request there is no
// answer to wait for; it then runs last and stops starting new looks once the
// budget is spent, so the caller's remaining work is still reached. A look not
// reached leaves its mailbox unmarked for the next run.
async function scheduleFirstLooks(looks: FirstLook[], logger: Logger) {
  if (!looks.length) return;

  try {
    after(() => runFirstLooks(looks, logger));
  } catch {
    await runFirstLooks(looks, logger, Date.now() + START_RULES_BUDGET_MS);
  }
}

async function runFirstLooks(
  looks: FirstLook[],
  logger: Logger,
  deadline = Number.POSITIVE_INFINITY,
) {
  for (const look of looks) {
    if (Date.now() > deadline) {
      logger.warn("Out of time for the first look at new mailboxes");
      return;
    }

    try {
      const { lookAtFirstMails } = await loadStartRules();
      await withTimeout(
        (signal) => lookAtFirstMails({ ...look, signal }),
        START_RULES_TIMEOUT_MS,
      );
    } catch (error) {
      if (error instanceof TimeoutError)
        look.logger.warn("Looking at the first mails took too long");
      else look.logger.warn("Could not look at the first mails", { error });
    }
  }
}

// The rule and AI code is heavy and needs the full environment, so it is only
// loaded once a mailbox really needs a start; every other caller of the
// watcher stays light.
function loadStartRules() {
  return import("@/utils/rule/start-rules");
}

class TimeoutError extends Error {}

// On timeout the signal is aborted, so a start that is still running stops
// before its next write and cannot clash with the retry on a later run.
function withStartTimeout<T>(run: (signal: AbortSignal) => Promise<T>) {
  return withTimeout(run, START_RULES_TIMEOUT_MS);
}

async function withTimeout<T>(
  run: (signal: AbortSignal) => Promise<T>,
  limitMs: number,
) {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;

  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(new TimeoutError());
    }, limitMs);
  });

  try {
    return await Promise.race([run(controller.signal), timeout]);
  } finally {
    clearTimeout(timer);
  }
}

const WATCH_RENEWAL_WINDOW_MS = 24 * 60 * 60 * 1000;

async function getEmailAccountsToWatch(userIds: string[] | null) {
  return prisma.emailAccount.findMany({
    where: {
      ...(userIds
        ? { userId: { in: userIds } }
        : {
            OR: [
              { watchEmailsExpirationDate: null },
              {
                watchEmailsExpirationDate: {
                  lte: new Date(Date.now() + WATCH_RENEWAL_WINDOW_MS),
                },
              },
            ],
          }),
      ...getPremiumUserFilter(),
      account: { disconnectedAt: null },
    },
    select: {
      id: true,
      email: true,
      watchEmailsExpirationDate: true,
      watchEmailsSubscriptionId: true,
      lastSyncedHistoryId: true,
      userId: true,
      accountId: true,
      account: {
        select: {
          provider: true,
          providerAccountId: true,
          access_token: true,
          refresh_token: true,
          expires_at: true,
          disconnectedAt: true,
        },
      },
      user: {
        select: {
          id: true,
          email: true,
          aiApiKey: true,
          errorMessages: true,
          premium: {
            select: premiumEntitlementSelect,
          },
        },
      },
    },
    orderBy: {
      watchEmailsExpirationDate: { sort: "asc", nulls: "first" },
    },
  });
}

// Outlasts /api/watch/all, which may run 800 seconds.
const WATCH_LOCK_SECONDS = 900;

async function watchEmailAccounts(
  emailAccounts: Awaited<ReturnType<typeof getEmailAccountsToWatch>>,
  logger: Logger,
): Promise<WatchEmailAccountResult[]> {
  if (!emailAccounts.length) return [];

  logger.info("Watching email accounts", { count: emailAccounts.length });

  const results: WatchEmailAccountResult[] = [];

  for (const emailAccount of emailAccounts) {
    try {
      const log = logger.with({
        emailAccountId: emailAccount.id,
        email: emailAccount.email,
        provider: emailAccount.account.provider,
      });
      // Two runs at once would cancel and create the Outlook subscription twice.
      const key = `watch-emails:running:${emailAccount.id}`;
      const lockToken = await acquireOwnedLock({
        key,
        processingTtlSeconds: WATCH_LOCK_SECONDS,
      });
      if (!lockToken) {
        log.info("Skipping mailbox, another run is watching it");
        continue;
      }
      try {
        const result = await watchEmailAccount(emailAccount, log);
        if (result) results.push(result);
      } finally {
        await clearOwnedLock({ key, lockToken });
      }
    } catch (error) {
      if (error instanceof Error) {
        const warn = [
          "Mail service not enabled",
          "Insufficient Permission",
          "AADSTS7000215", // Raw Azure AD error for invalid client secret (old tokens after secret rotation)
        ];

        if (
          isInvalidGrantError(error) ||
          warn.some((w) => error.message.includes(w))
        ) {
          logger.warn("Not watching emails for user", {
            email: emailAccount.email,
            error,
          });
          continue;
        }
      }

      logger.error("Error for user", { error });
      results.push({
        emailAccountId: emailAccount.id,
        status: "error",
        message:
          "An unexpected error occurred while setting up watch for this account.",
        errorDetails: error instanceof Error ? error.message : String(error),
      });
    }
  }

  return results;
}

async function watchEmailAccount(
  emailAccount: Awaited<ReturnType<typeof getEmailAccountsToWatch>>[number],
  logger: Logger,
): Promise<WatchEmailAccountResult | null> {
  const { account, user, watchEmailsExpirationDate } = emailAccount;

  const userHasAiAccess = hasAiAccess(
    getUserTier(user.premium),
    !!user.aiApiKey,
  );

  if (!userHasAiAccess) {
    logger.info("User does not have access to AI or cold email");

    if (
      watchEmailsExpirationDate &&
      new Date(watchEmailsExpirationDate) < new Date()
    ) {
      await prisma.emailAccount.updateMany({
        where: { id: emailAccount.id },
        data: {
          watchEmailsExpirationDate: null,
          watchEmailsSubscriptionId: null,
        },
      });
    }

    return null;
  }

  if (!account?.access_token || !account?.refresh_token) {
    logger.info("User has no access token or refresh token");

    return {
      emailAccountId: emailAccount.id,
      status: "error",
      message: "Missing authentication tokens.",
    };
  }

  logger.info("Watching emails for account");

  const provider = await createEmailProvider({
    emailAccountId: emailAccount.id,
    provider: account.provider,
    logger,
  });

  const result = await watchEmails({
    emailAccountId: emailAccount.id,
    provider,
    watchEndsAt: watchEmailsExpirationDate,
    lastSyncedHistoryId: emailAccount.lastSyncedHistoryId,
    logger,
  });

  if (!result.success) {
    await logErrorWithDedupe({
      logger,
      message: "Failed to watch emails for account",
      error: result.error,
      dedupeKeyParts: {
        scope: "watch/all",
        emailAccountId: emailAccount.id,
        operation: "watch-email-account",
      },
      ttlSeconds: 15 * 60,
      summaryIntervalSeconds: 5 * 60,
      level: result.expected ? "warn" : "error",
    });

    return {
      emailAccountId: emailAccount.id,
      status: "error",
      message: "Failed to set up watch for this account.",
      errorDetails:
        result.error instanceof Error
          ? result.error.message
          : String(result.error),
    };
  }

  if (isGoogleProvider(account.provider)) {
    try {
      const renamed = await syncGoogleEmailFromProfile({
        account: {
          id: emailAccount.accountId,
          userId: emailAccount.userId,
          providerId: account.provider,
          accountId: account.providerAccountId,
        },
        mailbox: { id: emailAccount.id, email: emailAccount.email },
        userEmail: user.email,
        accessToken: provider.getAccessToken(),
      });
      if (renamed) logger.info("Synced renamed Google mailbox address");
    } catch (error) {
      logger.warn("Failed to sync Google mailbox address", { error });
    }
  }

  const wasLapsed =
    !watchEmailsExpirationDate ||
    new Date(watchEmailsExpirationDate) < new Date();

  // A full mailbox doesn't always lapse the watch, so check for its banner too.
  const hasMailboxFullError = Boolean(
    (user.errorMessages as Record<string, unknown> | null)?.[
      mailboxFullErrorKey(emailAccount.id)
    ],
  );

  if (wasLapsed || hasMailboxFullError) {
    // The watch is healthy again, so clear its lapse and mailbox-full errors.
    // This lets us notify again if the account lapses in the future.
    await clearWatchErrorsIfResolved({
      userId: user.id,
      emailAccountId: emailAccount.id,
      logger,
    });
  }

  return {
    emailAccountId: emailAccount.id,
    status: "success",
    expirationDate: result.expirationDate,
  };
}

async function watchEmails({
  emailAccountId,
  provider,
  watchEndsAt,
  lastSyncedHistoryId,
  logger,
}: {
  emailAccountId: string;
  provider: EmailProvider;
  watchEndsAt: Date | null;
  lastSyncedHistoryId: string | null;
  logger: Logger;
}): Promise<
  | { success: true; expirationDate: Date }
  | { success: false; error: unknown; expected: boolean }
> {
  logger.info("Watching emails");
  let failedAccessToken: string | undefined;

  try {
    try {
      failedAccessToken = provider.getAccessToken();
    } catch {
      // The watch request may still refresh a missing cached access token.
    }
    if (isMicrosoftProvider(provider.name)) {
      const result = await createManagedOutlookSubscription({
        emailAccountId,
        logger,
      });

      if (result)
        return { success: true, expirationDate: result.expirationDate };
    } else {
      const result = await provider.watchEmails();

      if (result) {
        if (!watchEndsAt || watchEndsAt < new Date()) {
          await requestMailCheckAfterWatchEnded({
            emailAccountId,
            endedAt: watchEndsAt,
            hadWatch: Boolean(lastSyncedHistoryId),
          });
        }
        await prisma.emailAccount.update({
          where: { id: emailAccountId },
          data: { watchEmailsExpirationDate: result.expirationDate },
        });
        return { success: true, expirationDate: result.expirationDate };
      }
    }

    // The Outlook subscription manager already logged the underlying cause.
    const error = new Error("Provider returned no result for watch setup");
    return { success: false, error, expected: true };
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : String(error);

    const isInsufficientPermissions = errorMessage.includes(
      "Request had insufficient authentication scopes.",
    );
    const isInvalidGrant = isInvalidGrantError(error);

    if (isInsufficientPermissions || isInvalidGrant) {
      logger.warn("Auth failure while watching inbox - cleaning up tokens", {
        error,
      });
      await cleanupInvalidTokens({
        emailAccountId,
        reason: isInvalidGrant ? "invalid_grant" : "insufficient_permissions",
        failedAccessToken,
        logger,
      }).catch((cleanupError) =>
        logger.warn("Failed to clean up watch authentication failure", {
          cleanupError,
        }),
      );
      return { success: false, error, expected: true };
    }

    if (isExpectedWatchFailure(error, provider.name)) {
      return { success: false, error, expected: true };
    }

    captureException(error, { emailAccountId });
    return { success: false, error, expected: false };
  }
}

export async function stopWatchingEmailAccount({
  emailAccountId,
  provider,
  subscriptionId,
  logger,
}: {
  emailAccountId: string;
  provider: string;
  subscriptionId: string | null;
  logger: Logger;
}) {
  let emailProvider: EmailProvider;
  try {
    emailProvider = await createEmailProvider({
      emailAccountId,
      provider,
      logger,
    });
  } catch (error) {
    logger.warn("Could not create provider to unwatch account", {
      emailAccountId,
      error,
    });
    return;
  }

  await unwatchEmails({
    emailAccountId,
    provider: emailProvider,
    subscriptionId,
    logger,
  });
}

export async function unwatchEmails({
  emailAccountId,
  provider,
  subscriptionId,
  logger,
}: {
  emailAccountId: string;
  provider: EmailProvider;
  subscriptionId?: string | null;
  logger: Logger;
}) {
  try {
    logger.info("Unwatching emails");

    await provider.unwatchEmails(subscriptionId || undefined);
  } catch (error) {
    if (isInvalidGrantError(error)) {
      logger.warn("Error unwatching emails, invalid grant");
    } else {
      logger.error("Error unwatching emails", { error });
      captureException(error, { emailAccountId });
    }
  }

  // Clear the watch data regardless of provider
  await prisma.emailAccount.updateMany({
    where: { id: emailAccountId },
    data: {
      watchEmailsExpirationDate: null,
      watchEmailsSubscriptionId: null,
    },
  });
}

// Account-level issues are recorded by the provider wrapper (which disconnects
// the account), and transient Google errors clear up on the next cron run.
function isExpectedWatchFailure(error: unknown, providerName: string) {
  const provider = isMicrosoftProvider(providerName) ? "microsoft" : "google";
  if (classifyEmailAccountProviderIssue({ error, provider })) return true;
  if (provider !== "google") return false;

  const errorInfo = extractErrorInfo(error);
  return (
    isRetryableError(errorInfo).retryable ||
    isExistingGmailPushClientError(errorInfo)
  );
}

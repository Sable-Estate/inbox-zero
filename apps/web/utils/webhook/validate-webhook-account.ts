import { NextResponse } from "next/server";
import { z } from "zod";
import { env } from "@/env";
import {
  getUserTier,
  hasAiAccess,
  isPremiumRecord,
  premiumEntitlementSelect,
} from "@/utils/premium";
import { unwatchEmails } from "@/utils/email/watch-manager";
import { createEmailProvider } from "@/utils/email/provider";
import {
  getGmailClientForEmail,
  getOutlookClientForEmail,
} from "@/utils/email-account-client";
import { GmailProvider } from "@/utils/email/google";
import { OutlookProvider } from "@/utils/email/microsoft";
import prisma from "@/utils/prisma";
import type { Logger } from "@/utils/logger";
import { logErrorWithDedupe } from "@/utils/log-error-with-dedupe";
import { isSentMessageOpenTrackingOn } from "@/utils/email/sent-message-open/sent-message-open-tracking";
import type { Prisma } from "@/generated/prisma/client";
import {
  isGoogleProvider,
  isImapProvider,
  isMicrosoftProvider,
} from "@/utils/email/provider-types";

const subscriptionHistorySchema = z.array(
  z.object({ subscriptionId: z.string() }),
);

const webhookEmailAccountSelect = {
  id: true,
  email: true,
  userId: true,
  about: true,
  multiRuleSelectionEnabled: true,
  sensitiveDataPolicy: true,
  timezone: true,
  calendarBookingLink: true,
  draftReplyConfidence: true,
  lastSyncedHistoryId: true,
  autoCategorizeSenders: true,
  filingEnabled: true,
  filingPrompt: true,
  filingConfirmationSendEmail: true,
  watchEmailsSubscriptionId: true,
  watchEmailsSubscriptionHistory: true,
  sentMessageOpenTrackingChoice: true,
  account: {
    select: {
      provider: true,
      access_token: true,
      refresh_token: true,
      expires_at: true,
      disconnectedAt: true,
    },
  },
  rules: {
    where: { enabled: true },
    include: {
      actions: true,
    },
  },
  user: {
    select: {
      email: true,
      aiProvider: true,
      aiModel: true,
      aiApiKey: true,
      premium: {
        select: premiumEntitlementSelect,
      },
    },
  },
} satisfies Prisma.EmailAccountSelect;

type WebhookEmailAccount = Prisma.EmailAccountGetPayload<{
  select: typeof webhookEmailAccountSelect;
}>;

export async function getWebhookEmailAccount(
  where:
    | { id: string }
    | { email: string }
    | { watchEmailsSubscriptionId: string },
  logger: Logger,
) {
  let emailAccount: WebhookEmailAccount | null = null;

  if (!("watchEmailsSubscriptionId" in where)) {
    emailAccount = await prisma.emailAccount.findUnique({
      where,
      select: webhookEmailAccountSelect,
    });
  } else {
    emailAccount = await prisma.emailAccount.findFirst({
      where: { watchEmailsSubscriptionId: where.watchEmailsSubscriptionId },
      select: webhookEmailAccountSelect,
    });

    if (!emailAccount) {
      logger.info("Subscription not found in current field, checking history", {
        subscriptionId: where.watchEmailsSubscriptionId,
      });

      emailAccount = await prisma.emailAccount.findFirst({
        where: {
          watchEmailsSubscriptionHistory: {
            array_contains: [
              { subscriptionId: where.watchEmailsSubscriptionId },
            ],
          },
        },
        select: webhookEmailAccountSelect,
      });

      if (emailAccount) {
        logger.info("Found account by historical subscription ID", {
          subscriptionId: where.watchEmailsSubscriptionId,
          email: emailAccount.email,
          currentSubscriptionId: emailAccount.watchEmailsSubscriptionId,
        });
      }
    }
  }

  if (!emailAccount) {
    await logErrorWithDedupe({
      logger,
      message: "Account not found",
      // expected: providers keep sending webhooks for a while after an account is deleted
      level: "warn",
      context: {
        hasSubscriptionIdLookup: "watchEmailsSubscriptionId" in where,
      },
      dedupeKeyParts: {
        scope: "webhook/account-validation",
        email: "email" in where ? where.email : null,
        emailAccountId: "id" in where ? where.id : null,
        watchEmailsSubscriptionId:
          "watchEmailsSubscriptionId" in where
            ? where.watchEmailsSubscriptionId
            : null,
        lookupType:
          "watchEmailsSubscriptionId" in where
            ? "subscription"
            : "id" in where
              ? "id"
              : "email",
      },
      ttlSeconds: 10 * 60,
      summaryIntervalSeconds: 2 * 60,
    });
  }

  return emailAccount;
}

/**
 * The mailbox id of each Outlook subscription, or null if none has it. Finds
 * mailboxes in the same two steps as `getWebhookEmailAccount`, but for all ids
 * at once: one statement, and one more only when an id is an earlier one.
 */
export async function findMailboxIdsBySubscriptionId(
  subscriptionIds: string[],
): Promise<Map<string, string | null>> {
  const found = new Map<string, string | null>(
    subscriptionIds.map((subscriptionId) => [subscriptionId, null]),
  );
  if (found.size === 0) return found;

  const current = await prisma.emailAccount.findMany({
    where: { watchEmailsSubscriptionId: { in: [...found.keys()] } },
    select: { id: true, watchEmailsSubscriptionId: true },
  });
  for (const { id, watchEmailsSubscriptionId } of current) {
    if (watchEmailsSubscriptionId) found.set(watchEmailsSubscriptionId, id);
  }

  const missing = [...found.keys()].filter((key) => !found.get(key));
  if (missing.length === 0) return found;

  const earlier = await prisma.emailAccount.findMany({
    where: {
      OR: missing.map((subscriptionId) => ({
        watchEmailsSubscriptionHistory: {
          array_contains: [{ subscriptionId }],
        },
      })),
    },
    select: { id: true, watchEmailsSubscriptionHistory: true },
  });
  for (const { id, watchEmailsSubscriptionHistory: history } of earlier) {
    const entries = subscriptionHistorySchema.safeParse(history).data ?? [];
    for (const { subscriptionId } of entries) {
      if (missing.includes(subscriptionId)) found.set(subscriptionId, id);
    }
  }
  return found;
}

export type ValidatedWebhookAccountData = Awaited<
  ReturnType<typeof getWebhookEmailAccount>
>;

export type ValidatedWebhookAccount = {
  emailAccount: NonNullable<ValidatedWebhookAccountData>;
  hasAutomationRules: boolean;
  hasAiAccess: boolean;
  /** No rules or filing, so only the read-status match may run. */
  matchingOnly: boolean;
};

type ValidationResult =
  | { success: true; data: ValidatedWebhookAccount }
  | { success: false; response: NextResponse };

export async function cleanupWebhookAccountOnRateLimitSkip(
  emailAccount: ValidatedWebhookAccountData | null,
  logger: Logger,
) {
  if (!emailAccount) return;

  const premium = getWebhookAccountPremium(emailAccount.user);
  const userHasAiAccess = hasAiAccess(
    getUserTier(premium),
    !!emailAccount.user.aiApiKey,
  );
  const shouldUnwatch =
    !!emailAccount.account?.disconnectedAt || !premium || !userHasAiAccess;

  if (!shouldUnwatch) return;

  let provider = null;
  try {
    provider = await createEmailProviderForWebhookCleanup({
      emailAccountId: emailAccount.id,
      provider: emailAccount.account?.provider,
      logger,
    });
  } catch (error) {
    logger.warn("Provider creation failed for webhook cleanup", {
      emailAccountId: emailAccount.id,
      error: error instanceof Error ? error.message : error,
    });
  }

  if (provider) {
    await unwatchEmails({
      emailAccountId: emailAccount.id,
      provider,
      subscriptionId: emailAccount.watchEmailsSubscriptionId,
      logger,
    });
    return;
  }

  logger.warn(
    "Unable to create provider for webhook cleanup, clearing watch state locally",
    {
      emailAccountId: emailAccount.id,
    },
  );
  await prisma.emailAccount.updateMany({
    where: { id: emailAccount.id },
    data: {
      watchEmailsExpirationDate: null,
      watchEmailsSubscriptionId: null,
    },
  });
}

export type WebhookAccountRefusal =
  | "disconnected"
  | "no-plan"
  | "no-ai-access"
  | "nothing-on"
  | "no-tokens";

type WebhookDecisionInput = {
  filingEnabled: boolean;
  filingPrompt: string | null;
  sentMessageOpenTrackingChoice: boolean | null;
  rules: unknown[];
  account: {
    provider?: string | null;
    disconnectedAt: Date | null;
    access_token: string | null;
    refresh_token: string | null;
  } | null;
  user: {
    email: string;
    aiApiKey: string | null;
    premium: Parameters<typeof isPremiumRecord>[0];
  };
};

/**
 * Whether the webhook works on the new mail of a mailbox, and if not, why.
 * Pure, so that the daily check can use the same rule without the side
 * effects of `validateWebhookAccount`.
 */
export function decideWebhookAccount(emailAccount: WebhookDecisionInput):
  | {
      ok: true;
      hasAutomationRules: boolean;
      hasAiAccess: boolean;
      matchingOnly: boolean;
    }
  | { ok: false; reason: WebhookAccountRefusal } {
  if (emailAccount.account?.disconnectedAt) {
    return { ok: false, reason: "disconnected" };
  }

  const premium = getWebhookAccountPremium(emailAccount.user);
  if (!premium) return { ok: false, reason: "no-plan" };

  const userHasAiAccess = hasAiAccess(
    getUserTier(premium),
    !!emailAccount.user.aiApiKey,
  );
  if (!userHasAiAccess) return { ok: false, reason: "no-ai-access" };

  const hasAutomationRules = emailAccount.rules.length > 0;
  const hasFilingEnabled =
    emailAccount.filingEnabled && !!emailAccount.filingPrompt;
  const matchingOnly =
    !hasAutomationRules &&
    !hasFilingEnabled &&
    isSentMessageOpenTrackingOn({
      chosen: emailAccount.sentMessageOpenTrackingChoice,
      userEmail: emailAccount.user.email,
    });

  if (!hasAutomationRules && !hasFilingEnabled && !matchingOnly) {
    return { ok: false, reason: "nothing-on" };
  }

  // An IMAP mailbox signs in with a password, so it has no tokens.
  if (
    !isImapProvider(emailAccount.account?.provider) &&
    (!emailAccount.account?.access_token ||
      !emailAccount.account?.refresh_token)
  ) {
    return { ok: false, reason: "no-tokens" };
  }

  return {
    ok: true,
    hasAutomationRules,
    hasAiAccess: userHasAiAccess,
    matchingOnly,
  };
}

export async function validateWebhookAccount(
  emailAccount: ValidatedWebhookAccountData | null,
  logger: Logger,
): Promise<ValidationResult> {
  if (!emailAccount) {
    return { success: false, response: NextResponse.json({ ok: true }) };
  }

  const decision = decideWebhookAccount(emailAccount);
  if (decision.ok) {
    return {
      success: true,
      data: {
        emailAccount,
        hasAutomationRules: decision.hasAutomationRules,
        hasAiAccess: decision.hasAiAccess,
        matchingOnly: decision.matchingOnly,
      },
    };
  }

  const refused = {
    success: false as const,
    response: NextResponse.json({ ok: true }),
  };
  switch (decision.reason) {
    case "disconnected":
      logger.info("Skipping disconnected account");
      return refused;
    case "no-plan":
    case "no-ai-access": {
      if (decision.reason === "no-plan") {
        logger.info("Account not premium", {
          lemonSqueezyRenewsAt: emailAccount.user.premium?.lemonSqueezyRenewsAt,
          appleExpiresAt: emailAccount.user.premium?.appleExpiresAt,
          appleRevokedAt: emailAccount.user.premium?.appleRevokedAt,
          stripeSubscriptionStatus:
            emailAccount.user.premium?.stripeSubscriptionStatus,
        });
      } else {
        logger.info("Does not have ai access - unwatching", {
          hasApiKey: !!emailAccount.user.aiApiKey,
        });
      }
      const provider = await createEmailProvider({
        emailAccountId: emailAccount.id,
        provider: emailAccount.account?.provider,
        logger,
      });
      await unwatchEmails({
        emailAccountId: emailAccount.id,
        provider,
        subscriptionId: emailAccount.watchEmailsSubscriptionId,
        logger,
      });
      return refused;
    }
    case "nothing-on":
      logger.info("Has no rules enabled and filing not configured");
      return refused;
    case "no-tokens":
      logger.error("Missing access or refresh token");
      return refused;
  }
}

function getWebhookAccountPremium(user: WebhookDecisionInput["user"]) {
  return env.NEXT_PUBLIC_BYPASS_PREMIUM_CHECKS
    ? {
        tier: "PROFESSIONAL_ANNUALLY" as const,
        stripeSubscriptionStatus: "active",
        lemonSqueezyRenewsAt: null,
        appleSubscriptionStatus: null,
        appleExpiresAt: null,
        appleRevokedAt: null,
        adminGrantExpiresAt: null,
        adminGrantTier: null,
      }
    : isPremiumRecord(user.premium)
      ? (user.premium as Parameters<typeof getUserTier>[0])
      : undefined;
}

async function createEmailProviderForWebhookCleanup({
  emailAccountId,
  provider,
  logger,
}: {
  emailAccountId: string;
  provider: string | null | undefined;
  logger: Logger;
}) {
  if (isGoogleProvider(provider)) {
    const client = await getGmailClientForEmail({ emailAccountId, logger });
    return new GmailProvider(client, logger, emailAccountId);
  }

  if (isMicrosoftProvider(provider)) {
    const client = await getOutlookClientForEmail({ emailAccountId, logger });
    return new OutlookProvider(client, logger);
  }

  return null;
}

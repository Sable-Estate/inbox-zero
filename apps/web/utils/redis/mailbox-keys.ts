import { getAnalysisKey } from "@/utils/ai/knowledge/schedule-account-analysis";
import { getDigestSummaryLimitKey } from "@/utils/digest/summary-limit";
import { localMailBudgetPrefix } from "@/utils/email/local-mail-sync-budget";
import { createScopedLogger } from "@/utils/logger";
import { getMailboxPushCooldownKey } from "@/utils/mailbox-push";
import {
  localMailCategoriesKey,
  localMailFolderIdKey,
} from "@/utils/outlook/local-mail-sync";
import { getFirstEventKey } from "@/utils/posthog";
import { redis } from "@/utils/redis";
import { invalidateAccountValidation } from "@/utils/redis/account-validation";
import { getCategorizationProgressKey } from "@/utils/redis/categorization-progress";
import { threadKey } from "@/utils/redis/clean";
import { sessionKey } from "@/utils/redis/compose-session-draft";
import { getContactPhotosKey } from "@/utils/redis/contact-photos";
import { uploadKey } from "@/utils/redis/draft-attachment-upload";
import { getLabelCountsCacheKey } from "@/utils/redis/label-counts-key";
import { getRateLimitKey } from "@/utils/redis/email-provider-rate-limit";
import { getFollowUpProcessedKey } from "@/utils/redis/follow-up-processed";
import { getGmailHistoryCatchUpKey } from "@/utils/redis/gmail-history-catch-up";
import { labelsKey, sendAsKey } from "@/utils/redis/gmail-metadata-cache";
import {
  localMailHintCooldownKey,
  localMailInterestKey,
} from "@/utils/redis/local-mail-hints";
import {
  getFilingReplyAnswerKey,
  getMessageDoneKey,
  getMessageMovedInKey,
  getOutboundMessageKey,
  getProcessingMessageKey,
} from "@/utils/redis/message-processing";
import { getOutboundThreadStatusKey } from "@/utils/redis/outbound-thread-status";
import {
  categoryMapKey,
  folderIdsKey,
} from "@/utils/redis/outlook-metadata-cache";
import { getOutlookRateLimitCatchUpKey } from "@/utils/redis/outlook-rate-limit-catch-up";
import { getProviderIssueCleanupKey } from "@/utils/redis/provider-issue-cleanup";
import { getReplyKey } from "@/utils/redis/reply";
import { getSummaryKey } from "@/utils/redis/summary";

const logger = createScopedLogger("redis/mailbox-keys");

export const MAILBOX_KEY_COVERAGE = new Set([
  "account-validation.ts",
  "categorization-progress.ts",
  "clean.ts",
  "compose-session-draft.ts",
  "contact-photos.ts",
  "label-counts-key.ts",
  "draft-attachment-upload.ts",
  "email-provider-rate-limit.ts",
  "follow-up-processed.ts",
  "gmail-history-catch-up.ts",
  "gmail-metadata-cache.ts",
  "local-mail-hints.ts",
  "message-processing.ts",
  "outbound-thread-status.ts",
  "outlook-metadata-cache.ts",
  "outlook-rate-limit-catch-up.ts",
  "provider-issue-cleanup.ts",
  "reply.ts",
  "summary.ts",
]);

export async function clearMailboxCache({
  userId,
  emailAccountId,
  email,
}: {
  userId: string;
  emailAccountId: string;
  email: string;
}) {
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      clearKeys({ userId, emailAccountId, email }),
      new Promise<never>((_, reject) => {
        timeout = setTimeout(
          () => reject(new Error("Mailbox cache cleanup timed out")),
          20_000,
        );
      }),
    ]);
  } catch (error) {
    logger.error("Failed to clear mailbox cache", { error, emailAccountId });
  } finally {
    clearTimeout(timeout);
  }
}

async function clearKeys(input: {
  userId: string;
  emailAccountId: string;
  email: string;
}) {
  const { userId, emailAccountId: id, email } = input;
  const suffix = "mailbox-cleanup";
  const exactKeys = [
    getCategorizationProgressKey({ emailAccountId: id }),
    getContactPhotosKey(id),
    getRateLimitKey(id),
    getGmailHistoryCatchUpKey(id),
    labelsKey(id),
    sendAsKey(id),
    localMailInterestKey(id),
    localMailHintCooldownKey(id),
    folderIdsKey(id),
    categoryMapKey(id),
    getOutlookRateLimitCatchUpKey(id),
    getLabelCountsCacheKey(id),
    getMailboxPushCooldownKey(id),
    getAnalysisKey(id, "persona"),
    getAnalysisKey(id, "behavior"),
    getAnalysisKey(id, "writing-style"),
    localMailCategoriesKey(id),
    getDigestSummaryLimitKey(id),
  ];
  const patterns = [
    getReplyKey({ emailAccountId: id, messageId: "*" }),
    beforeLastColon(getSummaryKey({ emailAccountId: id, text: suffix })),
    `${getFollowUpProcessedKey(id, suffix).slice(0, -(suffix.length + 1))}:*`,
    `${getProviderIssueCleanupKey({ emailAccountId: id, reason: suffix }).slice(0, -(suffix.length + 1))}:*`,
    `${getOutboundMessageKey({ emailAccountId: id, messageId: suffix }).slice(0, -(suffix.length + 1))}:*`,
    `${getOutboundThreadStatusKey({ emailAccountId: id, threadId: suffix, messageId: suffix }).slice(0, -(suffix.length * 2 + 2))}:*`,
    `${getFilingReplyAnswerKey({ emailAccountId: id, messageId: suffix }).slice(0, -(suffix.length + 1))}:*`,
    `${getProcessingMessageKey({ userEmail: email, messageId: suffix }).slice(0, -(suffix.length + 1))}:*`,
    `${getMessageDoneKey({ userEmail: email, messageId: suffix }).slice(0, -(suffix.length + 1))}:*`,
    `${getMessageMovedInKey({ userEmail: email, messageId: suffix }).slice(0, -(suffix.length + 1))}:*`,
    `${threadKey({ emailAccountId: id, jobId: suffix, threadId: suffix }).slice(0, -(suffix.length * 2 + 2))}:*`,
    `${uploadKey(id, suffix).slice(0, -(suffix.length + 1))}:*`,
    `${sessionKey(id, suffix).slice(0, -(suffix.length + 1))}:*`,
    `${localMailFolderIdKey(id, suffix).slice(0, -(suffix.length + 1))}:*`,
    `${localMailBudgetPrefix("google")}:${id}:*`,
    `${localMailBudgetPrefix("microsoft")}:${id}:*`,
    `${getFirstEventKey(id, suffix).slice(0, -(suffix.length + 1))}:*`,
  ];

  const steps = [
    { family: "fixed-keys", run: () => redis.del(...exactKeys) },
    ...patterns.map((match) => ({
      family: match.split(":")[0],
      run: () => deleteMatchingKeys(match),
    })),
    {
      family: "account-validation",
      run: () => invalidateAccountValidation({ userId, emailAccountId: id }),
    },
  ];
  const results = await Promise.allSettled(steps.map((step) => step.run()));
  const failures = results.flatMap((result, index) =>
    result.status === "rejected"
      ? [{ family: steps[index].family, reason: result.reason }]
      : [],
  );
  if (!failures.length) return;

  const firstReason = failures[0].reason;
  logger.error("Failed to clear part of the mailbox cache", {
    emailAccountId: id,
    errorName:
      firstReason instanceof Error && firstReason.name
        ? firstReason.name
        : "unknown",
    failedFamilies: [...new Set(failures.map((failure) => failure.family))],
  });
}

async function deleteMatchingKeys(match: string) {
  let cursor = 0;
  do {
    const [nextCursor, keys] = await redis.scan(cursor, { match, count: 100 });
    cursor = Number(nextCursor);
    if (keys.length) await redis.del(...keys);
  } while (cursor !== 0);
}

function beforeLastColon(key: string) {
  return `${key.slice(0, key.lastIndexOf(":"))}:*`;
}

import type { MailWork } from "@/generated/prisma/client";
import {
  ExecutedRuleStatus,
  ScheduledActionStatus,
} from "@/generated/prisma/enums";
import prisma from "@/utils/prisma";
import { createScopedLogger, type Logger } from "@/utils/logger";
import { captureException } from "@/utils/error";
import { internalDateToDate } from "@/utils/date";
import { createEmailProvider } from "@/utils/email/provider";
import type { EmailProvider } from "@/utils/email/types";
import { classifyEmailAccountProviderIssue } from "@/utils/email/provider-health";
import { isMicrosoftProvider } from "@/utils/email/provider-types";
import { isEmailProviderRateLimitError } from "@/utils/email/is-provider-rate-limit-error";
import { isMessageNotFoundError } from "@/utils/email/is-message-not-found-error";
import {
  getEmailProviderRateLimitState,
  withRateLimitRecording,
} from "@/utils/email/rate-limit";
import { toRateLimitProvider } from "@/utils/email/rate-limit-mode-error";
import { createRunClock, type RunClock } from "@/utils/engine/run-clock";
import {
  clearMailCheck,
  findDueMailCheck,
  finishMailCheck,
  isMailCheckPastGiveUp,
  type MailCheck,
  noteFailedMailCheck,
  postponeMailCheck,
  saveUnhandledMail,
} from "@/utils/mail-work/check";
import {
  getErrorName,
  getRateLimitRetryAt,
  LOCK_HELD_WAIT_MS,
  MAIL_CHECK_ROW_ID,
  postponeMailbox,
  timestamp,
} from "@/utils/mail-work/store";
import {
  isMessageDone,
  withMessageProcessingLock,
} from "@/utils/redis/message-processing";
import { processHistoryItem } from "@/utils/webhook/process-history-item";
import {
  getWebhookEmailAccount,
  validateWebhookAccount,
  type ValidatedWebhookAccount,
} from "@/utils/webhook/validate-webhook-account";

const logger = createScopedLogger("mail-work");

const MINUTE_MS = 60 * 1000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;

const RUN_BUDGET_MS = 200 * 1000;
// Longer than a run can last, and than the five minutes of the message lock.
const LEASE_MS = 6 * MINUTE_MS;

const RETRY_WAITS_MS = [5 * MINUTE_MS, 15 * MINUTE_MS, HOUR_MS];
const LAST_RETRY_WAIT_MS = 3 * HOUR_MS;
const GIVE_UP_AFTER_MS = DAY_MS;
const GIVEN_UP_KEPT_MS = 30 * DAY_MS;

const MAILBOXES_AT_ONCE = 5;
const MAILBOXES_PER_RUN = 500;
const MESSAGES_PER_MAILBOX = 50;

type Summary = {
  mailboxes: number;
  done: number;
  failed: number;
  givenUp: number; // all rows that are kept as given up
};

type Lease = { emailAccountId: string; until: Date };

type MessageOutcome = "done" | "lock-held" | "too-late";

/**
 * One pass over the new mail that a webhook could not finish, and over the
 * mailboxes that asked to be looked through. A pass with nothing to do makes one database query. No message is started once the time
 * budget is used; the next run carries on.
 */
export async function runMailWork(
  clock: RunClock = createRunClock(new Date(), undefined, RUN_BUDGET_MS),
): Promise<Summary> {
  const work = await findWork(clock.now());
  const summary: Summary = {
    mailboxes: 0,
    done: 0,
    failed: 0,
    givenUp: work.givenUp,
  };

  if (work.expired > 0) {
    const { count } = await prisma.mailWork.deleteMany({
      where: { givenUpAt: { lt: keptSince(clock.now()) } },
    });
    summary.givenUp -= count;
  }
  if (work.mailboxes.length === 0) return summary;

  const queue = [...work.mailboxes];
  const takeMailboxes = async () => {
    while (!clock.expired()) {
      const emailAccountId = queue.shift();
      if (!emailAccountId) return;
      try {
        await workOnMailbox(emailAccountId, clock, summary);
      } catch (error) {
        logger.error("Mail work stopped for a mailbox", {
          emailAccountId,
          errorName: getErrorName(error),
        });
      }
    }
  };
  await Promise.all(
    Array.from({ length: MAILBOXES_AT_ONCE }, () => takeMailboxes()),
  );

  logger.info("Mail work run finished", summary);
  return summary;
}

async function workOnMailbox(
  emailAccountId: string,
  clock: RunClock,
  summary: Summary,
) {
  const log = logger.with({ emailAccountId });
  const lease = await claimMailbox(emailAccountId, clock.now());
  if (!lease) return;
  summary.mailboxes++;

  let open: MailWork[] = [];
  let check: MailCheck | null = null;
  let providerName: string | null | undefined;
  try {
    open = await findOpenRows(emailAccountId, clock.now());
    check = await findDueMailCheck(emailAccountId, clock.now());

    const emailAccount = await getWebhookEmailAccount(
      { id: emailAccountId },
      log,
    );
    if (!emailAccount) return;
    providerName = emailAccount.account?.provider;

    const rateLimit = await getEmailProviderRateLimitState({
      emailAccountId,
      logger: log,
    });
    if (rateLimit && rateLimit.retryAt > clock.now()) {
      await postponeMailbox(emailAccountId, rateLimit.retryAt);
      await postponeMailCheck(emailAccountId, rateLimit.retryAt);
      return;
    }

    const validation = await validateWebhookAccount(emailAccount, log);
    if (!validation.success) {
      await clearMailCheck(emailAccountId);
      await prisma.mailWork.deleteMany({ where: { emailAccountId } });
      return;
    }

    if (check && isMailCheckPastGiveUp(check, clock.now())) {
      await finishMailCheck(check, lease.until);
      log.warn("Mail check given up after 24 hours", {
        lastErrorName: check.lastErrorName,
      });
      check = null;
    }

    const tooLate = open.filter((row) => isPastGiveUp(row, clock.now()));
    open = open.filter((row) => !tooLate.includes(row));
    summary.givenUp += await giveUp(tooLate, clock.now(), log);
    if (open.length === 0 && !check) return;

    const provider = await createEmailProvider({
      emailAccountId,
      provider: validation.data.emailAccount.account.provider,
      logger: log,
    });

    if (check) {
      const dueCheck = check;
      try {
        const outcome = await withRateLimitRecording(
          {
            emailAccountId,
            provider: providerName,
            logger: log,
            source: "cron/mail-work",
          },
          () =>
            saveUnhandledMail({
              check: dueCheck,
              userEmail: validation.data.emailAccount.email,
              provider,
              clock,
              keepLease: () => renewLease(lease, clock.now()),
              logger: log,
            }),
        );
        switch (outcome) {
          case "lease-lost":
            return;
          case "out-of-time":
            await noteFailedMailCheck(check, "OutOfTime", clock.now(), log);
            break;
          case "done":
            await finishMailCheck(check, lease.until);
            open = await findOpenRows(emailAccountId, clock.now());
            break;
        }
      } catch (error) {
        if (isMailboxError(error, providerName)) throw error;
        await noteFailedMailCheck(check, getErrorName(error), clock.now(), log);
      }
      check = null;
    }

    while (open.length > 0 && !clock.expired()) {
      if (!(await renewLease(lease, clock.now()))) return;
      const [row] = open;
      const messageLog = log.with({
        messageId: row.messageId,
        threadId: row.threadId,
      });
      try {
        const outcome = await withRateLimitRecording(
          {
            emailAccountId,
            provider: providerName,
            logger: messageLog,
            source: "cron/mail-work",
          },
          () =>
            workOnMessage({
              row,
              provider,
              account: validation.data,
              now: clock.now(),
              logger: messageLog,
            }),
        );
        switch (outcome) {
          case "done":
            await prisma.mailWork.deleteMany({ where: rowKey(row) });
            summary.done++;
            break;
          case "lock-held":
            await prisma.mailWork.updateMany({
              where: rowKey(row),
              data: {
                nextTryAt: new Date(clock.now().getTime() + LOCK_HELD_WAIT_MS),
              },
            });
            break;
          case "too-late":
            summary.givenUp += await giveUp([row], clock.now(), log);
            break;
        }
      } catch (error) {
        // These would fail every other message of the mailbox in the same way.
        if (isMailboxError(error, providerName)) throw error;
        await noteFailedTry([row], error, clock.now(), messageLog);
        summary.failed++;
      }
      open.shift();
    }
  } catch (error) {
    if (isEmailProviderRateLimitError({ error, provider: providerName })) {
      const retryAt = getRateLimitRetryAt({
        error,
        provider: providerName,
        now: clock.now(),
      });
      await postponeMailbox(emailAccountId, retryAt);
      await postponeMailCheck(emailAccountId, retryAt);
      log.warn("Mail work waits for the rate limit of the provider", {
        retryAt: retryAt.toISOString(),
      });
      return;
    }
    if (check) {
      await noteFailedMailCheck(check, getErrorName(error), clock.now(), log);
    }
    if (open.length > 0) await noteFailedTry(open, error, clock.now(), log);
    summary.failed += open.length;
  } finally {
    await prisma.mailWork.updateMany({
      where: { emailAccountId, leaseUntil: lease.until },
      data: { leaseUntil: null },
    });
  }
}

function findOpenRows(emailAccountId: string, now: Date) {
  return prisma.mailWork.findMany({
    where: {
      emailAccountId,
      messageId: { not: MAIL_CHECK_ROW_ID },
      givenUpAt: null,
      nextTryAt: { lte: now },
    },
    orderBy: { nextTryAt: "asc" },
    take: MESSAGES_PER_MAILBOX,
  });
}

async function workOnMessage({
  row,
  provider,
  account: { emailAccount, hasAutomationRules, hasAiAccess, matchingOnly },
  now,
  logger,
}: {
  row: MailWork;
  provider: EmailProvider;
  account: ValidatedWebhookAccount;
  now: Date;
  logger: Logger;
}): Promise<MessageOutcome> {
  const lockKey = { userEmail: emailAccount.email, messageId: row.messageId };
  if (await isMessageDone(lockKey)) return "done";

  const message = await provider
    .getMessage(row.messageId)
    .catch((error: unknown) => {
      if (isMessageNotFoundError(error)) return null;
      throw error;
    });
  if (!message) return "done";

  const isSent = provider.isSentMessage(message);
  // Outlook rows are saved before the folder is known. Gmail rows only exist
  // for mail that was in the inbox or sent.
  if (
    isMicrosoftProvider(emailAccount.account.provider) &&
    !message.labelIds?.includes("INBOX") &&
    !message.labelIds?.includes("SENT")
  ) {
    return "done";
  }

  // The processor passes over mail older than a day without an error. Mail that
  // was newer when its row was saved was missed, so it must not count as done.
  const receivedAt = internalDateToDate(message.internalDate, {
    fallbackToNow: false,
  });
  const wasOld = isDayApart(receivedAt, row.createdAt);
  if (!isSent && !wasOld && isDayApart(receivedAt, now)) return "too-late";

  const result = await withMessageProcessingLock(lockKey, async () => {
    if (!matchingOnly) await logCutOffRuleRun(row, logger);
    await processHistoryItem(
      {
        messageId: row.messageId,
        threadId: row.threadId ?? undefined,
        message,
      },
      {
        provider,
        isNewMessage: true,
        emailAccount: {
          ...emailAccount,
          account: { provider: emailAccount.account.provider },
        },
        hasAutomationRules,
        hasAiAccess,
        matchingOnly,
        rules: emailAccount.rules,
        logger,
      },
    );
  });
  return result.skipped && !result.alreadyDone ? "lock-held" : "done";
}

// A rule run at APPLYING is never repeated, because part of it may have been
// sent. With a delayed action waiting, APPLYING is its normal state.
async function logCutOffRuleRun(row: MailWork, logger: Logger) {
  const cutOff = await prisma.executedRule.findFirst({
    where: {
      emailAccountId: row.emailAccountId,
      messageId: row.messageId,
      status: ExecutedRuleStatus.APPLYING,
      scheduledActions: {
        none: {
          status: {
            in: [
              ScheduledActionStatus.PENDING,
              ScheduledActionStatus.EXECUTING,
            ],
          },
        },
      },
    },
    select: { id: true },
  });
  if (cutOff) {
    logger.warn("Mail work: rule run was cut off", {
      executedRuleId: cutOff.id,
    });
  }
}

async function noteFailedTry(
  rows: MailWork[],
  error: unknown,
  now: Date,
  logger: Logger,
) {
  const lastErrorName = getErrorName(error);
  for (const row of rows) {
    const tries = row.tries + 1;
    await prisma.mailWork.updateMany({
      where: rowKey(row),
      data: { tries, lastErrorName, nextTryAt: getNextTryAt(row, now) },
    });
  }
  logger.warn("Mail work failed; trying again later", {
    errorName: lastErrorName,
    messages: rows.length,
  });
}

function getNextTryAt(row: MailWork, now: Date) {
  const wait = RETRY_WAITS_MS[row.tries] ?? LAST_RETRY_WAIT_MS;
  return new Date(
    Math.min(
      now.getTime() + wait,
      // Not later than the moment the row is given up.
      Math.max(row.createdAt.getTime() + GIVE_UP_AFTER_MS, now.getTime()),
    ),
  );
}

// The lease on the mailbox keeps the count and the report of the day in step.
async function giveUp(rows: MailWork[], now: Date, logger: Logger) {
  if (rows.length === 0) return 0;
  const [{ emailAccountId }] = rows;
  const startOfDay = new Date(now);
  startOfDay.setUTCHours(0, 0, 0, 0);
  const earlierToday = await prisma.mailWork.count({
    where: { emailAccountId, givenUpAt: { gte: startOfDay } },
  });
  const { count } = await prisma.mailWork.updateMany({
    where: {
      emailAccountId,
      messageId: { in: rows.map((row) => row.messageId) },
      givenUpAt: null,
    },
    data: { givenUpAt: now, leaseUntil: null },
  });
  if (count === 0) return 0;

  const lastErrorName = rows.find((row) => row.lastErrorName)?.lastErrorName;
  logger.warn("Mail work given up after 24 hours", { count, lastErrorName });
  if (earlierToday === 0) {
    captureException(new Error("New mail was not processed within 24 hours"), {
      emailAccountId,
      extra: { count, lastErrorName },
    });
  }
  return count;
}

// Everything that is due, in one query.
async function findWork(now: Date) {
  const at = timestamp(now);
  const rows = await prisma.$queryRaw<
    {
      kind: "mailbox" | "check" | "given_up" | "expired";
      id: string | null;
      n: number;
    }[]
  >`
    (SELECT 'mailbox' AS kind, w."emailAccountId" AS id, count(*)::int AS n
      FROM "MailWork" w
      WHERE w."givenUpAt" IS NULL AND w."nextTryAt" <= ${at}
        AND w."messageId" <> ${MAIL_CHECK_ROW_ID}
        AND NOT EXISTS (
          SELECT 1 FROM "MailWork" leased
          WHERE leased."emailAccountId" = w."emailAccountId"
            AND leased."leaseUntil" > ${at})
      GROUP BY w."emailAccountId"
      ORDER BY min(w."nextTryAt")
      LIMIT ${MAILBOXES_PER_RUN})
    UNION ALL
    (SELECT 'check', e.id, 1
      FROM "EmailAccount" e
      WHERE e."mailCheckNextTryAt" <= ${at} AND e."mailCheckFrom" IS NOT NULL
        AND NOT EXISTS (
          SELECT 1 FROM "MailWork" leased
          WHERE leased."emailAccountId" = e.id
            AND leased."leaseUntil" > ${at})
      ORDER BY e."mailCheckNextTryAt"
      LIMIT ${MAILBOXES_PER_RUN})
    UNION ALL
    SELECT 'given_up', NULL, count(*)::int
      FROM "MailWork" WHERE "givenUpAt" IS NOT NULL
    UNION ALL
    SELECT 'expired', NULL, count(*)::int
      FROM "MailWork" WHERE "givenUpAt" < ${timestamp(keptSince(now))}`;

  const count = (kind: string) => rows.find((r) => r.kind === kind)?.n ?? 0;
  const mailboxes = rows.flatMap((r) => r.id ?? []);
  return {
    mailboxes: [...new Set(mailboxes)],
    givenUp: count("given_up"),
    expired: count("expired"),
  };
}

// Leases all open rows of the mailbox, if no run holds any of them. A due mail
// check gets a row of its own first, so that it is leased in the same way and
// a mailbox without other rows can be leased at all. The last statement starts after the advisory lock is granted, so it sees the lease of
// a run that claimed the mailbox a moment earlier.
async function claimMailbox(
  emailAccountId: string,
  now: Date,
): Promise<Lease | null> {
  const until = new Date(now.getTime() + LEASE_MS);
  const [, , claimed] = await prisma.$transaction([
    prisma.$executeRaw`
      SELECT pg_advisory_xact_lock(hashtextextended(${`mail-work:${emailAccountId}`}, 0))`,
    prisma.$executeRaw`
      INSERT INTO "MailWork"
        ("emailAccountId", "messageId", "nextTryAt", "createdAt")
      SELECT id, ${MAIL_CHECK_ROW_ID}, ${timestamp(now)}, ${timestamp(now)}
      FROM "EmailAccount"
      WHERE id = ${emailAccountId} AND "mailCheckFrom" IS NOT NULL
        AND "mailCheckNextTryAt" <= ${timestamp(now)}
      ON CONFLICT DO NOTHING`,
    prisma.$executeRaw`
      UPDATE "MailWork" SET "leaseUntil" = ${timestamp(until)}
      WHERE "emailAccountId" = ${emailAccountId} AND "givenUpAt" IS NULL
        AND NOT EXISTS (
          SELECT 1 FROM "MailWork" leased
          WHERE leased."emailAccountId" = ${emailAccountId}
            AND leased."leaseUntil" > ${timestamp(now)})`,
  ]);
  return claimed > 0 ? { emailAccountId, until } : null;
}

// False when the lease ran out and another run took the mailbox over, or when
// a webhook has finished all its messages meanwhile.
async function renewLease(lease: Lease, now: Date) {
  const until = new Date(now.getTime() + LEASE_MS);
  const { count } = await prisma.mailWork.updateMany({
    where: { emailAccountId: lease.emailAccountId, leaseUntil: lease.until },
    data: { leaseUntil: until },
  });
  if (count === 0) return false;
  lease.until = until;
  return true;
}

function isMailboxError(error: unknown, providerName?: string | null) {
  const provider = toRateLimitProvider(providerName);
  if (!provider) return false;
  return (
    isEmailProviderRateLimitError({ error, provider }) ||
    classifyEmailAccountProviderIssue({ error, provider }) !== null
  );
}

function isPastGiveUp(row: MailWork, now: Date) {
  return now.getTime() - row.createdAt.getTime() >= GIVE_UP_AFTER_MS;
}

function isDayApart(from: Date, to: Date) {
  return to.getTime() - from.getTime() > DAY_MS;
}

function rowKey({ emailAccountId, messageId }: MailWork) {
  return { emailAccountId, messageId };
}

function keptSince(now: Date) {
  return new Date(now.getTime() - GIVEN_UP_KEPT_MS);
}

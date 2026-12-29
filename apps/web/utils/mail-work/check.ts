import prisma from "@/utils/prisma";
import type { Logger } from "@/utils/logger";
import { mapWithConcurrency } from "@/utils/async";
import type { EmailProvider } from "@/utils/email/types";
import type { RunClock } from "@/utils/engine/run-clock";
import { getEarliestMailCheckDate } from "@/utils/mail-work/request";
import { MAIL_CHECK_ROW_ID, saveMailWork } from "@/utils/mail-work/store";
import {
  isMessageDone,
  isMessageMovedIn,
} from "@/utils/redis/message-processing";

const MINUTE_MS = 60 * 1000;
const HOUR_MS = 60 * MINUTE_MS;
const FIRST_RETRY_WAIT_MS = 5 * MINUTE_MS;
const GIVE_UP_AFTER_MS = 24 * HOUR_MS;

export const MAX_MESSAGES = 2000;
const PAGE_SIZE = 500;
const DONE_LOOKUPS_AT_ONCE = 20;

export type MailCheck = {
  emailAccountId: string;
  from: Date;
  nextTryAt: Date; // changes with every new request
  tries: number;
  startedAt: Date;
  lastErrorName: string | null;
};

export async function findDueMailCheck(
  emailAccountId: string,
  now: Date,
): Promise<MailCheck | null> {
  const [account, row] = await Promise.all([
    prisma.emailAccount.findUnique({
      where: { id: emailAccountId },
      select: { mailCheckFrom: true, mailCheckNextTryAt: true },
    }),
    prisma.mailWork.findUnique({
      where: {
        emailAccountId_messageId: {
          emailAccountId,
          messageId: MAIL_CHECK_ROW_ID,
        },
      },
    }),
  ]);
  if (!account?.mailCheckFrom || !account.mailCheckNextTryAt || !row) {
    return null;
  }
  if (account.mailCheckNextTryAt > now) return null;
  return {
    emailAccountId,
    from: account.mailCheckFrom,
    nextTryAt: account.mailCheckNextTryAt,
    tries: row.tries,
    startedAt: row.createdAt,
    lastErrorName: row.lastErrorName,
  };
}

/**
 * Saves a row for each message of the inbox and sent folder that nothing has
 * handled yet. Reads ids only.
 */
export async function saveUnhandledMail({
  check,
  userEmail,
  provider,
  clock,
  keepLease,
  logger,
}: {
  check: MailCheck;
  userEmail: string;
  provider: EmailProvider;
  clock: RunClock;
  keepLease: () => Promise<boolean>;
  logger: Logger;
}): Promise<"done" | "out-of-time" | "lease-lost"> {
  const { emailAccountId } = check;
  const earliest = getEarliestMailCheckDate(clock.now());
  const after = check.from > earliest ? check.from : earliest;
  let left = MAX_MESSAGES;
  let saved = 0;

  for (const folder of ["inbox", "sent"] as const) {
    const seenPageTokens = new Set<string>();
    let pageToken: string | undefined;
    do {
      if (left === 0) {
        logger.warn("Mail check reached its limit; older mail is left out", {
          limit: MAX_MESSAGES,
        });
        return "done";
      }
      if (clock.expired()) return "out-of-time";
      if (!(await keepLease())) return "lease-lost";

      const page = await provider.getMessageIdsInFolder({
        folder,
        after,
        maxResults: Math.min(PAGE_SIZE, left),
        pageToken,
      });
      const messages = page.messages.slice(0, left);
      left -= messages.length;

      const unhandled = await findUnhandled(messages, {
        emailAccountId,
        userEmail,
      });
      // A message that has a row already keeps it as it is.
      await saveMailWork(
        unhandled.map(({ id, threadId }) => ({
          emailAccountId,
          messageId: id,
          threadId,
        })),
        0,
        clock.now(),
      );
      saved += unhandled.length;

      pageToken = page.nextPageToken;
      if (pageToken) {
        if (seenPageTokens.has(pageToken)) {
          throw new Error("Mail check got the same page twice");
        }
        seenPageTokens.add(pageToken);
      }
    } while (pageToken);
  }

  logger.info("Mail check finished", {
    after: after.toISOString(),
    listed: MAX_MESSAGES - left,
    unhandled: saved,
  });
  return "done";
}

/**
 * Removes the request unless a new one came in meanwhile, and its row. The
 * rows it saved take over the lease of this run.
 */
export async function finishMailCheck(check: MailCheck, leaseUntil: Date) {
  const { emailAccountId } = check;
  await prisma.$transaction([
    prisma.mailWork.updateMany({
      where: {
        emailAccountId,
        givenUpAt: null,
        messageId: { not: MAIL_CHECK_ROW_ID },
      },
      data: { leaseUntil },
    }),
    prisma.emailAccount.updateMany({
      where: {
        id: emailAccountId,
        mailCheckFrom: check.from,
        mailCheckNextTryAt: check.nextTryAt,
      },
      data: { mailCheckFrom: null, mailCheckNextTryAt: null },
    }),
    prisma.mailWork.deleteMany({
      where: { emailAccountId, messageId: MAIL_CHECK_ROW_ID },
    }),
  ]);
}

export async function noteFailedMailCheck(
  { emailAccountId, tries }: MailCheck,
  errorName: string,
  now: Date,
  logger: Logger,
) {
  const wait = tries === 0 ? FIRST_RETRY_WAIT_MS : HOUR_MS;
  await prisma.$transaction([
    prisma.mailWork.updateMany({
      where: { emailAccountId, messageId: MAIL_CHECK_ROW_ID },
      data: { tries: { increment: 1 }, lastErrorName: errorName },
    }),
    prisma.emailAccount.updateMany({
      where: { id: emailAccountId, mailCheckFrom: { not: null } },
      data: { mailCheckNextTryAt: new Date(now.getTime() + wait) },
    }),
  ]);
  logger.info("Mail check not finished; trying again later", { errorName });
}

/** For a rate limit. Not counted as a try. */
export async function postponeMailCheck(emailAccountId: string, until: Date) {
  await prisma.emailAccount.updateMany({
    where: {
      id: emailAccountId,
      mailCheckFrom: { not: null },
      mailCheckNextTryAt: { lt: until },
    },
    data: { mailCheckNextTryAt: until },
  });
}

/** For a mailbox that has no plan or no rules. */
export async function clearMailCheck(emailAccountId: string) {
  await prisma.emailAccount.updateMany({
    where: { id: emailAccountId, mailCheckFrom: { not: null } },
    data: { mailCheckFrom: null, mailCheckNextTryAt: null },
  });
}

export function isMailCheckPastGiveUp(check: MailCheck, now: Date) {
  return now.getTime() - check.startedAt.getTime() >= GIVE_UP_AFTER_MS;
}

async function findUnhandled<T extends { id: string }>(
  messages: T[],
  { emailAccountId, userEmail }: { emailAccountId: string; userEmail: string },
) {
  if (messages.length === 0) return [];
  const executed = await prisma.executedRule.findMany({
    where: {
      emailAccountId,
      messageId: { in: messages.map(({ id }) => id) },
    },
    select: { messageId: true },
  });
  const withRuleRun = new Set(executed.map(({ messageId }) => messageId));
  const rest = messages.filter(({ id }) => !withRuleRun.has(id));
  const done = await mapWithConcurrency(rest, DONE_LOOKUPS_AT_ONCE, ({ id }) =>
    isMessageDone({ userEmail, messageId: id }),
  );
  const notDone = rest.filter((_, i) => !done[i]);
  // Mail the webhook skipped on purpose: a failed read leaves it as it was.
  const movedIn = await mapWithConcurrency(
    notDone,
    DONE_LOOKUPS_AT_ONCE,
    ({ id }) => isMessageMovedIn({ userEmail, messageId: id }),
  );
  return notDone.filter((_, i) => !movedIn[i]);
}

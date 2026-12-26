import prisma from "@/utils/prisma";
import { createEmailProvider } from "@/utils/email/provider";
import { extractNameFromEmail, splitRecipientList } from "@/utils/email";
import { isThreadNotFoundError } from "@/utils/email/thread-not-found";
import { TZDate } from "@date-fns/tz";
import type { Logger } from "@/utils/logger";
import { withTimeout } from "@/utils/today/with-timeout";
import { decideWaiting, messageDate } from "@/utils/today/waiting-state";
import type { EmailThread } from "@/utils/email/types";

export const WAITING_WINDOW_DAYS = 30;
export const TODAY_BLOCK_ROWS = 5;
/** An email without an answer is late from the third calendar day after it. */
export const LATE_AFTER_DAYS = 3;
// Accepted: with several mailboxes each gives its newest two or three, so
// "newest" is by mailbox, not across all of them.
// Provider reads for this block, all mailboxes together (at least two each).
const MAX_THREAD_READS = 12;
const MIN_READS_PER_ACCOUNT = 2;

type WaitingAccount = { id: string; provider: string; email: string };

export type WaitingRow = {
  threadId: string;
  emailAccountId: string;
  name: string;
  subject: string;
  snippet: string;
  date: string;
  messageId: string;
  /** Calendar days without an answer; only set once the email is late. */
  lateDays: number | null;
};

export async function loadWaitingThreads({
  accounts,
  mailboxCount = accounts.length,
  now,
  timeZone = "UTC",
  logger,
}: {
  accounts: WaitingAccount[];
  /** All the person's mailboxes, so reading one of them keeps its own share. */
  mailboxCount?: number;
  now: Date;
  /** The zone of the person's device: days are counted on its calendar. */
  timeZone?: string;
  logger: Logger;
}) {
  const lateBefore = getLateCutoff(now, timeZone);
  const since = new Date(now.getTime() - WAITING_WINDOW_DAYS * 86_400_000);
  const readsPerAccount = Math.max(
    MIN_READS_PER_ACCOUNT,
    Math.ceil(MAX_THREAD_READS / Math.max(1, mailboxCount)),
  );

  // Every mailbox is asked side by side: a slow one holds up only itself.
  const perAccount = await Promise.all(
    accounts.map((account) =>
      readAccount({
        account,
        since,
        lateBefore,
        now,
        timeZone,
        readsPerAccount,
        logger,
      }),
    ),
  );

  const failedAccountIds = perAccount.flatMap((item) =>
    item.failed ? [item.account.id] : [],
  );
  const moreAccountIds = perAccount.flatMap((item) =>
    item.hasMore ? [item.account.id] : [],
  );
  const rows = perAccount
    .flatMap((item) => item.found)
    .sort(
      (a, b) =>
        Number(b.row.lateDays !== null) - Number(a.row.lateDays !== null) ||
        b.sentAt - a.sentAt,
    )
    .slice(0, TODAY_BLOCK_ROWS)
    .map(({ row }) => row);
  // Threads a limit left unread: "nobody is waited on" cannot be said of them.
  return { rows, failedAccountIds, moreAccountIds };
}

async function readAccount({
  account,
  since,
  lateBefore,
  now,
  timeZone,
  readsPerAccount,
  logger,
}: {
  account: WaitingAccount;
  since: Date;
  lateBefore: Date;
  now: Date;
  timeZone: string;
  readsPerAccount: number;
  logger: Logger;
}) {
  const found: Array<{ row: WaitingRow; sentAt: number }> = [];
  let failed = false;
  let hasMore = false;
  try {
    // Late emails are asked for apart, so fresh ones cannot push them out.
    // One more than is read tells whether the mailbox holds more.
    const [late, recent] = await Promise.all(
      [{ gte: since, lt: lateBefore }, { gte: lateBefore }].map((sentAt) =>
        prisma.threadTracker.findMany({
          where: {
            emailAccountId: account.id,
            type: "AWAITING",
            resolved: false,
            sentAt,
          },
          orderBy: { sentAt: "desc" },
          distinct: ["threadId"],
          take: MAX_THREAD_READS + 1,
          select: { threadId: true, messageId: true, sentAt: true },
        }),
      ),
    );
    const lateIds = new Set(late.map((item) => item.threadId));
    const tracked = [
      ...late,
      ...recent.filter((item) => !lateIds.has(item.threadId)),
    ];
    hasMore = tracked.length > readsPerAccount;
    const candidates = tracked.slice(0, readsPerAccount);
    if (!candidates.length) return { account, found, failed, hasMore };

    // Connecting counts against the same 8 seconds as the read itself.
    const provider = createEmailProvider({
      emailAccountId: account.id,
      provider: account.provider,
      logger: logger.with({ emailAccountId: account.id }),
    });
    provider.catch(() => undefined);
    const results = await Promise.allSettled(
      candidates.map((candidate) =>
        withTimeout(
          provider.then((opened) => opened.getThread(candidate.threadId)),
        ),
      ),
    );
    results.forEach((result, index) => {
      if (result.status === "rejected") {
        // Only a thread that is gone is left out; any other failure must not
        // look like "you are waiting on no one".
        if (!isThreadNotFoundError(result.reason)) {
          if (!failed)
            logger.error("Failed to read a waiting thread", {
              error: result.reason,
              emailAccountId: account.id,
            });
          failed = true;
        }
        return;
      }
      const candidate = candidates[index];
      const row = toWaitingRow(result.value, {
        ...candidate,
        account,
        lateBefore,
        now,
        timeZone,
      });
      if (row) found.push({ row, sentAt: candidate.sentAt.getTime() });
    });
  } catch (error) {
    logger.error("Failed to read waiting threads", {
      error,
      emailAccountId: account.id,
    });
    failed = true;
  }
  return { account, found, failed, hasMore };
}

function toWaitingRow(
  thread: EmailThread,
  candidate: {
    threadId: string;
    messageId: string;
    sentAt: Date;
    account: WaitingAccount;
    lateBefore: Date;
    now: Date;
    timeZone: string;
  },
): WaitingRow | null {
  if (!thread.messages.length) return null;
  const waiting = decideWaiting({
    messages: thread.messages,
    trackedMessageId: candidate.messageId,
    ownEmail: candidate.account.email,
  });
  if (!waiting) return null;
  const sent = waiting.message;
  // A tracker can also come from an incoming promise ("I'll send it Friday"):
  // then the person we wait on is the sender, not the recipient.
  const recipient = waiting.fromOthers
    ? (sent.headers.from ?? "")
    : (splitRecipientList(sent.headers.to ?? "")[0] ?? "");
  const parsed = messageDate(sent);
  const sentDate = Number.isNaN(parsed.getTime()) ? candidate.sentAt : parsed;
  const late = !waiting.fromOthers && sentDate < candidate.lateBefore;
  return {
    threadId: candidate.threadId,
    emailAccountId: candidate.account.id,
    messageId: sent.id,
    name: extractNameFromEmail(recipient) || recipient,
    subject: sent.subject || sent.headers.subject || "",
    snippet: sent.snippet || thread.snippet || "",
    date: sentDate.toISOString(),
    lateDays: late
      ? calendarDaysBetween(sentDate, candidate.now, candidate.timeZone)
      : null,
  };
}

/** Sent before this moment means three calendar days have passed. */
function getLateCutoff(now: Date, timeZone: string) {
  const local = new TZDate(now, timeZone);
  return new TZDate(
    local.getFullYear(),
    local.getMonth(),
    local.getDate() - (LATE_AFTER_DAYS - 1),
    0,
    0,
    0,
    0,
    timeZone,
  );
}

function calendarDaysBetween(from: Date, to: Date, timeZone: string) {
  const start = new TZDate(from, timeZone);
  const end = new TZDate(to, timeZone);
  return Math.round(
    (Date.UTC(end.getFullYear(), end.getMonth(), end.getDate()) -
      Date.UTC(start.getFullYear(), start.getMonth(), start.getDate())) /
      86_400_000,
  );
}

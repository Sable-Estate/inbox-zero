import prisma from "@/utils/prisma";
import { createEmailProvider } from "@/utils/email/provider";
import {
  extractEmailAddress,
  extractNameFromEmail,
  isSameEmailAddress,
  splitRecipientList,
} from "@/utils/email";
import { isThreadNotFoundError } from "@/utils/email/thread-not-found";
import { internalDateToDate } from "@/utils/date";
import type { Logger } from "@/utils/logger";
import { withTimeout } from "@/utils/today/with-timeout";
import type { EmailThread } from "@/utils/email/types";

export const WAITING_WINDOW_DAYS = 30;
export const TODAY_BLOCK_ROWS = 5;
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
};

export async function loadWaitingThreads({
  accounts,
  mailboxCount = accounts.length,
  now,
  logger,
}: {
  accounts: WaitingAccount[];
  /** All the person's mailboxes, so reading one of them keeps its own share. */
  mailboxCount?: number;
  now: Date;
  logger: Logger;
}) {
  const since = new Date(now.getTime() - WAITING_WINDOW_DAYS * 86_400_000);
  const readsPerAccount = Math.max(
    MIN_READS_PER_ACCOUNT,
    Math.ceil(MAX_THREAD_READS / Math.max(1, mailboxCount)),
  );

  // Every mailbox is asked side by side: a slow one holds up only itself.
  const perAccount = await Promise.all(
    accounts.map((account) =>
      readAccount({ account, since, readsPerAccount, logger }),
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
    .sort((a, b) => b.sentAt - a.sentAt)
    .slice(0, TODAY_BLOCK_ROWS)
    .map(({ row }) => row);
  // Threads a limit left unread: "nobody is waited on" cannot be said of them.
  return { rows, failedAccountIds, moreAccountIds };
}

async function readAccount({
  account,
  since,
  readsPerAccount,
  logger,
}: {
  account: WaitingAccount;
  since: Date;
  readsPerAccount: number;
  logger: Logger;
}) {
  const found: Array<{ row: WaitingRow; sentAt: number }> = [];
  let failed = false;
  let hasMore = false;
  try {
    // One more than is read tells whether the mailbox holds more.
    const tracked = await prisma.threadTracker.findMany({
      where: {
        emailAccountId: account.id,
        type: "AWAITING",
        resolved: false,
        sentAt: { gte: since },
      },
      orderBy: { sentAt: "desc" },
      distinct: ["threadId"],
      take: MAX_THREAD_READS + 1,
      select: { threadId: true, messageId: true, sentAt: true },
    });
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
      const row = toWaitingRow(result.value, { ...candidate, account });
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
  },
): WaitingRow | null {
  if (!thread.messages.length) return null;
  // A deleted conversation sits in Trash (or Spam) until it is purged.
  if (thread.messages.every((message) => isBinned(message.labelIds)))
    return null;
  const sent =
    thread.messages.find((message) => message.id === candidate.messageId) ??
    thread.messages[thread.messages.length - 1];
  // A tracker can also come from an incoming promise ("I'll send it Friday"):
  // then the person we wait on is the sender, not the recipient.
  // A send-as alias is not the mailbox address, so the SENT label counts first.
  const fromOthers =
    !sent.labelIds?.includes("SENT") &&
    !isSameEmailAddress(
      extractEmailAddress(sent.headers.from ?? ""),
      candidate.account.email,
    );
  const recipient = fromOthers
    ? (sent.headers.from ?? "")
    : (splitRecipientList(sent.headers.to ?? "")[0] ?? "");
  const sentDate = internalDateToDate(sent.internalDate ?? sent.date, {
    fallbackToNow: false,
  });
  return {
    threadId: candidate.threadId,
    emailAccountId: candidate.account.id,
    name: extractNameFromEmail(recipient) || recipient,
    subject: sent.subject || sent.headers.subject || "",
    snippet: sent.snippet || thread.snippet || "",
    date: (Number.isNaN(sentDate.getTime())
      ? candidate.sentAt
      : sentDate
    ).toISOString(),
  };
}

function isBinned(labelIds: string[] | undefined) {
  return Boolean(labelIds?.some((id) => id === "TRASH" || id === "SPAM"));
}

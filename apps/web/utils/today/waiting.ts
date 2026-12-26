import prisma from "@/utils/prisma";
import { createEmailProvider } from "@/utils/email/provider";
import { runWithBoundedConcurrency } from "@/utils/async";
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
const READ_CONCURRENCY = 4;
const CANDIDATES_PER_ACCOUNT = 12;
// Provider reads for this block, all mailboxes together.
const MAX_THREAD_READS = 12;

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
  now,
  logger,
}: {
  accounts: WaitingAccount[];
  now: Date;
  logger: Logger;
}) {
  const since = new Date(now.getTime() - WAITING_WINDOW_DAYS * 86_400_000);
  const failedAccountIds: string[] = [];

  const perAccount = await Promise.all(
    accounts.map(async (account) => {
      try {
        const rows = await prisma.threadTracker.findMany({
          where: {
            emailAccountId: account.id,
            type: "AWAITING",
            resolved: false,
            sentAt: { gte: since },
          },
          orderBy: { sentAt: "desc" },
          distinct: ["threadId"],
          take: CANDIDATES_PER_ACCOUNT,
          select: { threadId: true, messageId: true, sentAt: true },
        });
        return rows.map((row) => ({ ...row, account }));
      } catch (error) {
        logger.error("Failed to read waiting threads", {
          error,
          emailAccountId: account.id,
        });
        failedAccountIds.push(account.id);
        return [];
      }
    }),
  );

  // The newest of every mailbox first, then the second of each, so one busy
  // mailbox cannot use up the reads.
  const candidates = interleave(
    perAccount.map((list) =>
      [...list].sort((a, b) => b.sentAt.getTime() - a.sentAt.getTime()),
    ),
  );

  const providers = new Map<
    string,
    Promise<{ getThread: (id: string) => Promise<EmailThread> } | null>
  >();
  const providerFor = (account: WaitingAccount) => {
    let provider = providers.get(account.id);
    if (!provider) {
      provider = createEmailProvider({
        emailAccountId: account.id,
        provider: account.provider,
        logger: logger.with({ emailAccountId: account.id }),
      }).catch((error) => {
        logger.error("Failed to open mailbox for waiting threads", {
          error,
          emailAccountId: account.id,
        });
        if (!failedAccountIds.includes(account.id))
          failedAccountIds.push(account.id);
        return null;
      });
      providers.set(account.id, provider);
    }
    return provider;
  };

  const found: Array<{ row: WaitingRow; sentAt: number }> = [];
  let attempted = 0;
  let skipped = 0;
  for (let i = 0; i < candidates.length; ) {
    if (found.length >= TODAY_BLOCK_ROWS || attempted >= MAX_THREAD_READS)
      break;
    const batch = candidates
      .slice(i, i + READ_CONCURRENCY)
      .filter((candidate) => {
        const failed = failedAccountIds.includes(candidate.account.id);
        if (failed) skipped++;
        return !failed;
      })
      .slice(0, MAX_THREAD_READS - attempted);
    i += READ_CONCURRENCY;
    attempted += batch.length;
    const results = await runWithBoundedConcurrency({
      items: batch,
      concurrency: READ_CONCURRENCY,
      run: async (candidate) => {
        const provider = await providerFor(candidate.account);
        if (!provider) return null;
        return withTimeout(provider.getThread(candidate.threadId));
      },
    });
    for (const { item, result } of results) {
      if (found.length >= TODAY_BLOCK_ROWS) break;
      if (result.status === "rejected") {
        // Only a thread that is gone is left out; any other failure must not
        // look like "you are waiting on no one".
        if (!isThreadNotFoundError(result.reason)) {
          logger.error("Failed to read a waiting thread", {
            error: result.reason,
            emailAccountId: item.account.id,
          });
          if (!failedAccountIds.includes(item.account.id))
            failedAccountIds.push(item.account.id);
        }
        continue;
      }
      if (!result.value) continue;
      const row = toWaitingRow(result.value, item);
      if (row) found.push({ row, sentAt: item.sentAt.getTime() });
    }
  }

  const rows = found.sort((a, b) => b.sentAt - a.sentAt).map(({ row }) => row);
  // Threads a limit left unread: "nobody is waited on" cannot be said of them.
  const unchecked =
    rows.length >= TODAY_BLOCK_ROWS
      ? 0
      : Math.max(0, candidates.length - attempted - skipped);
  return { rows, failedAccountIds, unchecked };
}

function interleave<T>(lists: T[][]) {
  const merged: T[] = [];
  const longest = Math.max(0, ...lists.map((list) => list.length));
  for (let rank = 0; rank < longest; rank++) {
    for (const list of lists) {
      if (rank < list.length) merged.push(list[rank]);
    }
  }
  return merged;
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

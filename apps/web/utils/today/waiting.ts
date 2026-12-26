import prisma from "@/utils/prisma";
import { createEmailProvider } from "@/utils/email/provider";
import { runWithBoundedConcurrency } from "@/utils/async";
import { extractNameFromEmail, splitRecipientList } from "@/utils/email";
import { internalDateToDate } from "@/utils/date";
import type { Logger } from "@/utils/logger";
import type { EmailThread } from "@/utils/email/types";

export const WAITING_WINDOW_DAYS = 30;
export const TODAY_BLOCK_ROWS = 5;
const READ_CONCURRENCY = 5;
const CANDIDATES_PER_ACCOUNT = 12;
const MAX_THREAD_READS = 25;

type WaitingAccount = { id: string; provider: string };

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

  const candidates = perAccount
    .flat()
    .sort((a, b) => b.sentAt.getTime() - a.sentAt.getTime())
    .slice(0, MAX_THREAD_READS);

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

  const rows: WaitingRow[] = [];
  for (let i = 0; i < candidates.length; i += READ_CONCURRENCY) {
    if (rows.length >= TODAY_BLOCK_ROWS) break;
    const batch = candidates.slice(i, i + READ_CONCURRENCY);
    const results = await runWithBoundedConcurrency({
      items: batch,
      concurrency: READ_CONCURRENCY,
      run: async (candidate) => {
        const provider = await providerFor(candidate.account);
        if (!provider) return null;
        return provider.getThread(candidate.threadId);
      },
    });
    for (const { item, result } of results) {
      if (rows.length >= TODAY_BLOCK_ROWS) break;
      // A deleted thread cannot be read; it is left out, not an error.
      if (result.status !== "fulfilled" || !result.value) continue;
      const row = toWaitingRow(result.value, item);
      if (row) rows.push(row);
    }
  }

  return { rows, failedAccountIds };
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
  const sent =
    thread.messages.find((message) => message.id === candidate.messageId) ??
    thread.messages[thread.messages.length - 1];
  const recipient = splitRecipientList(sent.headers.to ?? "")[0] ?? "";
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

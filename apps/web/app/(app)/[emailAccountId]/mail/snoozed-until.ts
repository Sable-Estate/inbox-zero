import { EMAIL_ACCOUNT_HEADER } from "@/utils/config";
import type { SnoozedThreadsResponse } from "@/app/api/user/snoozed-threads/route";

const ENDPOINT = "/api/user/snoozed-threads";

/**
 * Until when each thread is snoozed, keyed like the list rows: `accountId:threadId`
 * when mailboxes are joined, the thread id alone for one mailbox. A mailbox that
 * fails to answer is left out and listed in `failedAccountIds`.
 */
export async function loadSnoozedUntil({
  accountIds,
  joined,
  fetchImpl = fetch,
}: {
  accountIds: string[];
  joined: boolean;
  fetchImpl?: typeof fetch;
}) {
  const until = new Map<string, Date>();
  const failedAccountIds: string[] = [];
  await Promise.all(
    accountIds.map(async (accountId) => {
      try {
        const response = await fetchImpl(ENDPOINT, {
          headers: { [EMAIL_ACCOUNT_HEADER]: accountId },
        });
        if (!response.ok) throw new Error(`Status ${response.status}`);
        const body = (await response.json()) as SnoozedThreadsResponse;
        for (const thread of body.threads) {
          until.set(
            joined ? `${accountId}:${thread.threadId}` : thread.threadId,
            new Date(thread.scheduledFor),
          );
        }
      } catch {
        failedAccountIds.push(accountId);
      }
    }),
  );
  return { until, failedAccountIds };
}

export async function endSnooze({
  accountId,
  threadId,
  fetchImpl = fetch,
}: {
  accountId: string;
  threadId: string;
  fetchImpl?: typeof fetch;
}) {
  const response = await fetchImpl(ENDPOINT, {
    method: "DELETE",
    headers: {
      "Content-Type": "application/json",
      [EMAIL_ACCOUNT_HEADER]: accountId,
    },
    body: JSON.stringify({ threadIds: [threadId] }),
  });
  if (!response.ok) throw new Error(`Status ${response.status}`);
}

/**
 * Ends a snooze and keeps its time, so the toast can snooze the thread again
 * for the same time. A time that has passed leaves nothing to restore.
 */
export async function endSnoozeWithUndo({
  accountId,
  threadId,
  until,
  now = () => new Date(),
  fetchImpl = fetch,
}: {
  accountId: string;
  threadId: string;
  until: Date | undefined;
  now?: () => Date;
  fetchImpl?: typeof fetch;
}): Promise<{ undo?: () => Promise<boolean> }> {
  await endSnooze({ accountId, threadId, fetchImpl });
  if (!until || until.getTime() <= now().getTime()) return {};
  return {
    undo: async () => {
      if (until.getTime() <= now().getTime()) return false;
      const response = await fetchImpl(ENDPOINT, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          [EMAIL_ACCOUNT_HEADER]: accountId,
        },
        body: JSON.stringify({
          threadIds: [threadId],
          snoozedUntil: until.toISOString(),
        }),
      });
      if (!response.ok) throw new Error(`Status ${response.status}`);
      return true;
    },
  };
}

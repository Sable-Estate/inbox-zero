import type { UpcomingScheduledEmailsResponse } from "@/app/api/user/scheduled-emails/route";
import { upcomingScheduledEmailsKey } from "@/hooks/useHiddenDraftMessageIds";

type Row = UpcomingScheduledEmailsResponse["scheduledEmails"][number];

/**
 * One GET per mailbox, as the single-mailbox list does, joined by send time.
 * A mailbox that fails is named in `failedAccountIds`; the others still show.
 */
export async function loadScheduledForMailboxes(
  accountIds: string[],
  fetcher: (
    key: ReturnType<typeof upcomingScheduledEmailsKey>,
  ) => Promise<unknown>,
) {
  const failedAccountIds: string[] = [];
  const perAccount = await Promise.all(
    accountIds.map(async (accountId) => {
      try {
        const response = (await fetcher(
          upcomingScheduledEmailsKey(accountId),
        )) as UpcomingScheduledEmailsResponse;
        return response.scheduledEmails.map((row) => ({ accountId, row }));
      } catch {
        failedAccountIds.push(accountId);
        return [];
      }
    }),
  );
  const rows: Array<{ accountId: string; row: Row }> = perAccount
    .flat()
    .sort(
      (a, b) =>
        new Date(a.row.sendAt).getTime() - new Date(b.row.sendAt).getTime(),
    );
  return { rows, failedAccountIds };
}

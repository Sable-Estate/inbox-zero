import { arrangeMeetings } from "@/utils/today/meetings-merge";
import { BLOCK_ROWS as TODAY_BLOCK_ROWS } from "@/app/(app)/[emailAccountId]/today/today-rows";
import { getThreadTimestamp } from "@/utils/threads/sort";
import type { GetAllThreadsResponse } from "@/app/api/threads/all/route";
import type { GetTodayMeetingsResponse } from "@/app/api/user/today/meetings/route";
import type { GetTodayMessagesResponse } from "@/app/api/user/today/messages/route";
import type { GetTodayWaitingResponse } from "@/app/api/user/today/waiting/route";

// Each merge puts the fresh answer of one mailbox in place of what was shown
// for it, and leaves everything the other mailboxes gave as it was.

export function mergeThreads(
  old: GetAllThreadsResponse,
  fresh: GetAllThreadsResponse,
  emailAccountId: string,
): GetAllThreadsResponse {
  const threads = [
    ...old.threads.filter((thread) => thread.account.id !== emailAccountId),
    ...fresh.threads,
  ].sort((a, b) => getThreadTimestamp(b) - getThreadTimestamp(a));
  return {
    threads,
    labelsByAccount: { ...old.labelsByAccount, ...fresh.labelsByAccount },
    // The mailbox just read again has the newer continuation mark; one that
    // failed gave none, so the old one stays.
    nextPageToken: fresh.failedAccountIds.includes(emailAccountId)
      ? old.nextPageToken
      : fresh.nextPageToken,
    failedAccountIds: withoutId(old.failedAccountIds, emailAccountId).concat(
      fresh.failedAccountIds,
    ),
  };
}

export function mergeWaiting(
  old: GetTodayWaitingResponse,
  fresh: GetTodayWaitingResponse,
  emailAccountId: string,
): GetTodayWaitingResponse {
  const rows = [
    ...old.rows.filter((row) => row.emailAccountId !== emailAccountId),
    ...fresh.rows,
  ]
    .sort(
      (a, b) =>
        Number(b.lateDays !== null) - Number(a.lateDays !== null) ||
        b.date.localeCompare(a.date),
    )
    .slice(0, TODAY_BLOCK_ROWS);
  return {
    rows,
    failedAccountIds: withoutId(old.failedAccountIds, emailAccountId).concat(
      fresh.failedAccountIds,
    ),
    moreAccountIds: withoutId(old.moreAccountIds, emailAccountId).concat(
      fresh.moreAccountIds,
    ),
    rules: old.rules,
  };
}

export function mergeMeetings(
  old: GetTodayMeetingsResponse,
  fresh: GetTodayMeetingsResponse,
  emailAccountId: string,
): GetTodayMeetingsResponse {
  const failedCalendars = [
    ...old.failedCalendars.filter(
      (item) => item.emailAccountId !== emailAccountId,
    ),
    ...fresh.failedCalendars,
  ];
  return {
    events: arrangeMeetings([
      ...old.events.filter((event) => event.emailAccountId !== emailAccountId),
      ...fresh.events,
    ]),
    hasCalendar: old.hasCalendar || fresh.hasCalendar,
    someUnreadable: failedCalendars.length > 0,
    failedCalendars,
  };
}

export function mergeChats(
  old: GetTodayMessagesResponse,
  fresh: GetTodayMessagesResponse,
  emailAccountId: string,
): GetTodayMessagesResponse {
  const rows = [
    ...old.rows.filter((row) => row.emailAccountId !== emailAccountId),
    ...fresh.rows,
  ]
    .sort((a, b) => b.date.localeCompare(a.date))
    .slice(0, TODAY_BLOCK_ROWS);
  const totalByAccount = {
    ...old.totalByAccount,
    [emailAccountId]: fresh.totalByAccount[emailAccountId] ?? 0,
  };
  return {
    rows,
    total: Object.values(totalByAccount).reduce((sum, n) => sum + n, 0),
    totalByAccount,
    failedAccountIds: withoutId(old.failedAccountIds, emailAccountId).concat(
      fresh.failedAccountIds,
    ),
  };
}

function withoutId(ids: string[], id: string) {
  return ids.filter((item) => item !== id);
}

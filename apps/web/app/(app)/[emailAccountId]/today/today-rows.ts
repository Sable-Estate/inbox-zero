import {
  extractNameFromEmail,
  isSameEmailAddress,
  extractEmailAddress,
} from "@/utils/email";
import { getRuleLabel } from "@/utils/rule/consts";
import { SystemType } from "@/generated/prisma/enums";
import { prefixPath } from "@/utils/path";
import { getThreadTimestamp } from "@/utils/threads/sort";
import type { GetAllThreadsResponse } from "@/app/api/threads/all/route";
import type { GetTodayWaitingResponse } from "@/app/api/user/today/waiting/route";
import type { GetTodayMessagesResponse } from "@/app/api/user/today/messages/route";

export const BLOCK_ROWS = 5;

/** Mail the assistant has already sorted away as not needing a person today. */
const CAN_WAIT_LABELS = [
  SystemType.NEWSLETTER,
  SystemType.MARKETING,
  SystemType.RECEIPT,
  SystemType.NOTIFICATION,
  SystemType.CALENDAR,
  SystemType.COLD_EMAIL,
].map((type) => getRuleLabel(type).toLowerCase());

export type TodayRowData = {
  key: string;
  emailAccountId: string;
  href: string;
  title: string;
  time: Date | null;
  subject: string;
  preview: string;
  /** Only on a late row of "Waiting on others". */
  late?: { days: number; threadId: string; messageId: string };
};

type ListThread = GetAllThreadsResponse["threads"][number];

export function threadToRow(
  thread: ListThread,
  ownAddresses: string[],
): TodayRowData {
  const newestFirst = [...thread.messages].sort(
    (a, b) => Number(b.internalDate ?? 0) - Number(a.internalDate ?? 0),
  );
  const message =
    newestFirst.find(
      (item) =>
        !ownAddresses.some((address) =>
          isSameEmailAddress(extractEmailAddress(item.headers.from), address),
        ),
    ) ?? newestFirst[0];
  const timestamp = getThreadTimestamp(thread);
  return {
    key: `mail:${thread.account.id}:${thread.id}`,
    emailAccountId: thread.account.id,
    href: openMailHref(thread.account.id, thread.id),
    title: message
      ? extractNameFromEmail(message.headers.from) || message.headers.from
      : "",
    time: timestamp ? new Date(timestamp) : null,
    subject: message?.subject || message?.headers.subject || "",
    preview: message?.snippet || thread.snippet || "",
  };
}

export function waitingToRow(
  row: GetTodayWaitingResponse["rows"][number],
): TodayRowData {
  return {
    key: `waiting:${row.emailAccountId}:${row.threadId}`,
    emailAccountId: row.emailAccountId,
    href: openMailHref(row.emailAccountId, row.threadId),
    title: row.name,
    time: new Date(row.date),
    subject: row.subject,
    preview: row.snippet,
    late:
      row.lateDays === null
        ? undefined
        : {
            days: row.lateDays,
            threadId: row.threadId,
            messageId: row.messageId,
          },
  };
}

export function chatToRow(
  row: GetTodayMessagesResponse["rows"][number],
): TodayRowData {
  const params = new URLSearchParams({ conversationId: row.conversationId });
  return {
    key: `chat:${row.emailAccountId}:${row.conversationId}`,
    emailAccountId: row.emailAccountId,
    href: prefixPath(row.emailAccountId, `/mail/chats?${params.toString()}`),
    title: row.name,
    time: new Date(row.date),
    subject: row.workspace ?? "",
    preview: row.text,
  };
}

export function threadKey(thread: ListThread) {
  return `${thread.account.id}:${thread.id}`;
}

/** The newest message that someone else wrote: your own answer is not news. */
export function newestIncomingAt(thread: ListThread, ownAddresses: string[]) {
  return getThreadTimestamp({
    messages: thread.messages.filter(
      (message) =>
        !message.labelIds?.includes("SENT") &&
        !ownAddresses.some((address) =>
          isSameEmailAddress(
            extractEmailAddress(message.headers.from),
            address,
          ),
        ),
    ),
  });
}

export function carriesCanWaitLabel(
  thread: ListThread,
  labelsByAccount: GetAllThreadsResponse["labelsByAccount"],
) {
  const labels = labelsByAccount[thread.account.id] ?? {};
  return thread.messages.some((message) =>
    (message.labelIds ?? []).some((labelId) => {
      const name = labels[labelId]?.name?.trim().toLowerCase();
      return name !== undefined && CAN_WAIT_LABELS.includes(name);
    }),
  );
}

/** New emails: unread, not shown above, not sorted away. The rest can wait. */
export function pickNewEmails({
  threads,
  labelsByAccount,
  shownElsewhere,
  hasMore,
}: {
  threads: ListThread[];
  labelsByAccount: GetAllThreadsResponse["labelsByAccount"];
  shownElsewhere: Set<string>;
  hasMore: boolean;
}) {
  const candidates = threads.filter(
    (thread) => !shownElsewhere.has(threadKey(thread)),
  );
  const shown = candidates
    .filter((thread) => !carriesCanWaitLabel(thread, labelsByAccount))
    .slice(0, BLOCK_ROWS);
  return {
    shown,
    canWait: candidates.length - shown.length,
    canWaitIsAtLeast: hasMore,
  };
}

export function openMailHref(emailAccountId: string, threadId: string) {
  const params = new URLSearchParams({ "thread-id": threadId });
  return prefixPath(emailAccountId, `/mail?${params.toString()}`);
}

/** What the top line says: a count, or "more than five". */
export function countNeedsAnswer({
  emailRows,
  hasMoreEmails,
  chatTotal,
}: {
  emailRows: number;
  hasMoreEmails: boolean;
  chatTotal: number;
}) {
  const total = emailRows + chatTotal;
  if (hasMoreEmails || total > BLOCK_ROWS) return { more: true as const };
  return { more: false as const, count: total };
}

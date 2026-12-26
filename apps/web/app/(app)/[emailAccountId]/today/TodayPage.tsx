"use client";

import { useEffect, useMemo, type ReactNode } from "react";
import Link from "next/link";
import { Plural, Trans, useLingui } from "@lingui/react/macro";
import { useAccount } from "@/providers/EmailAccountProvider";
import { useAccounts } from "@/hooks/useAccounts";
import {
  isAnsweredSince,
  ignoreWaitingRead,
  isWaitingHidden,
  noteThreadsRead,
  noteWaitingRead,
  useAnsweredThreads,
} from "@/store/answered-threads";
import { Button } from "@/components/ui/button";
import { getMailboxDisplays } from "@/utils/mailbox/mailbox-display";
import { prefixPath } from "@/utils/path";
import {
  BlockError,
  BlockNote,
  TodayBlock,
} from "@/app/(app)/[emailAccountId]/today/TodayBlock";
import {
  TodayRow,
  type TodayRowProps,
} from "@/app/(app)/[emailAccountId]/today/TodayRow";
import {
  BLOCK_ROWS,
  chatToRow,
  countNeedsAnswer,
  newestIncomingAt,
  pickNewEmails,
  threadKey,
  threadToRow,
  waitingToRow,
  type TodayRowData,
} from "@/app/(app)/[emailAccountId]/today/today-rows";
import {
  formatClock,
  formatRowTime,
  formatTodayTitle,
  splitMeetings,
  type MeetingView,
} from "@/app/(app)/[emailAccountId]/today/today-time";
import {
  mergeChats,
  mergeMeetings,
  mergeThreads,
  mergeWaiting,
} from "@/app/(app)/[emailAccountId]/today/today-merge";
import { WaitingActions } from "@/app/(app)/[emailAccountId]/today/WaitingActions";
import { useScheduledAnswerFailures } from "@/app/(app)/[emailAccountId]/today/use-scheduled-answer-failures";
import { useWaitingActions } from "@/app/(app)/[emailAccountId]/today/use-waiting-actions";
import {
  CHATS_URL,
  meetingsUrl,
  NEEDS_ANSWER_URL,
  NEW_EMAILS_URL,
  useMailboxRetry,
  waitingUrl,
  useMeetings,
  useNowOnReturn,
  useNeedsAnswerEmails,
  useNewEmails,
  useUnansweredChats,
  useWaiting,
} from "@/app/(app)/[emailAccountId]/today/use-today-data";

export function TodayPage() {
  const { emailAccountId } = useAccount();
  const { i18n } = useLingui();
  const now = useNowOnReturn();
  const { data: accountsData, error: accountsError } = useAccounts();
  const answered = useAnsweredThreads();
  const accountsKnown = Boolean(accountsData) && !accountsError;

  const { displays, ownAddresses, lostIds } = useMemo(() => {
    const connected = (accountsData?.emailAccounts ?? []).filter(
      (account) => account.account.disconnectedAt === null,
    );
    return {
      displays: Object.fromEntries(
        getMailboxDisplays(accountsData?.emailAccounts ?? []).map((display) => [
          display.id,
          display,
        ]),
      ),
      ownAddresses: connected.map((account) => account.email),
      // Access lost for good: the server no longer reads these, so nothing can
      // be said about them, least of all an all clear.
      lostIds: (accountsData?.emailAccounts ?? [])
        .filter(
          (account) =>
            account.includeInAllAccounts &&
            account.account.disconnectedAt !== null,
        )
        .map((account) => account.id),
    };
  }, [accountsData?.emailAccounts]);

  const needsEmails = useNeedsAnswerEmails();
  const chats = useUnansweredChats();
  const waiting = useWaiting();
  const meetings = useMeetings(now);
  const newEmails = useNewEmails();
  const waitingActions = useWaitingActions({
    onChanged: () => waiting.mutate(),
  });
  useScheduledAnswerFailures(emailAccountId);

  // What the lists know of each thread's newest incoming time is what an
  // answer is marked with later; it comes from the provider, not this device.
  useEffect(() => {
    for (const data of [needsEmails.data, newEmails.data])
      if (data)
        noteThreadsRead(
          data,
          data.threads.map((thread) => ({
            key: threadKey(thread),
            newestIncomingAt: newestIncomingAt(thread, ownAddresses),
          })),
        );
  }, [needsEmails.data, newEmails.data, ownAddresses]);

  useEffect(() => {
    if (waiting.data) noteWaitingRead(waiting.data);
  }, [waiting.data]);

  const needsRetry = useMailboxRetry({
    mutate: needsEmails.mutate,
    url: NEEDS_ANSWER_URL,
    merge: mergeThreads,
  });
  const chatsRetry = useMailboxRetry({
    mutate: chats.mutate,
    url: CHATS_URL,
    merge: mergeChats,
  });
  const waitingRetry = useMailboxRetry({
    mutate: waiting.mutate,
    url: waitingUrl(),
    merge: mergeWaitingOfOne,
  });
  const meetingsRetry = useMailboxRetry({
    mutate: meetings.mutate,
    url: meetingsUrl(now),
    merge: mergeMeetings,
  });
  const newRetry = useMailboxRetry({
    mutate: newEmails.mutate,
    url: NEW_EMAILS_URL,
    merge: mergeThreads,
  });

  const toRow = (data: TodayRowData): TodayRowProps => ({
    href: data.href,
    title: data.title,
    time: data.time ? formatRowTime(data.time, now, i18n.locale) : undefined,
    detail: [data.subject, data.preview].filter(Boolean).join(" — "),
    mailbox: displays[data.emailAccountId],
  });

  const isHidden = (thread: Parameters<typeof threadKey>[0]) =>
    isAnsweredSince(
      answered,
      threadKey(thread),
      newestIncomingAt(thread, ownAddresses),
    );
  const waitingRows = (waiting.data?.rows ?? []).filter(
    (row) =>
      !isWaitingHidden(answered, `${row.emailAccountId}:${row.threadId}`),
  );
  const noAllClear = !accountsKnown || lostIds.length > 0;
  const needsEmailRows = (needsEmails.data?.threads ?? [])
    .filter((thread) => !isHidden(thread))
    .map((thread) => threadToRow(thread, ownAddresses));
  const chatRows = (chats.data?.rows ?? []).map(chatToRow);
  const needsRows = [...needsEmailRows, ...chatRows]
    .sort((a, b) => (b.time?.getTime() ?? 0) - (a.time?.getTime() ?? 0))
    .slice(0, BLOCK_ROWS);
  const needsFailedIds = [
    ...new Set([
      ...lostIds,
      ...(needsEmails.data?.failedAccountIds ?? []),
      ...(chats.data?.failedAccountIds ?? []),
    ]),
  ];
  // A mailbox that failed keeps its page token open, so "more" proves nothing then.
  const hasMoreEmails =
    Boolean(needsEmails.data?.nextPageToken) &&
    !needsEmails.data?.failedAccountIds.length;
  const needsReady =
    Boolean(needsEmails.data) &&
    !needsEmails.error &&
    !chats.isLoading &&
    !chats.error;
  const needsCount = countNeedsAnswer({
    emailRows: needsEmailRows.length,
    hasMoreEmails,
    chatTotal: chats.data?.total ?? 0,
  });

  // A count we cannot back is left out: a failed read, or no rule finding replies.
  const emptyNeeds = !needsCount.more && needsCount.count === 0;
  const topLine = !accountsKnown
    ? accountsError
      ? "none"
      : "loading"
    : needsEmails.error ||
        chats.error ||
        needsFailedIds.length ||
        (emptyNeeds && (waiting.error || waiting.data?.rules.toReply === false))
      ? "none"
      : needsReady && !(emptyNeeds && waiting.isLoading)
        ? "ready"
        : "loading";

  const shownAbove = new Set([
    ...needsRows.flatMap((row) =>
      row.key.startsWith("mail:") ? [row.key.slice("mail:".length)] : [],
    ),
    ...(waiting.data?.rows ?? []).map(
      (row) => `${row.emailAccountId}:${row.threadId}`,
    ),
  ]);
  const newPick = newEmails.data
    ? pickNewEmails({
        threads: newEmails.data.threads.filter((thread) => !isHidden(thread)),
        labelsByAccount: newEmails.data.labelsByAccount,
        shownElsewhere: shownAbove,
        hasMore:
          Boolean(newEmails.data.nextPageToken) &&
          !newEmails.data.failedAccountIds.length,
      })
    : null;

  const split = meetings.data
    ? splitMeetings(meetings.data.events, now)
    : { today: [], comingUp: [] };
  const allInboxes = prefixPath(emailAccountId, "/mail?accountScope=all");
  const rulesHref = prefixPath(emailAccountId, "/automation");

  const retryCalendars = () => {
    const failed = meetings.data?.failedCalendars ?? [];
    if (!failed.length) return meetings.mutate();
    for (const id of new Set(failed.map((item) => item.emailAccountId)))
      meetingsRetry.retry(id);
  };

  const failedNames = (ids: string[] | undefined) =>
    (ids ?? []).map((id) => displays[id]?.name ?? id).join(", ");

  return (
    <main className="mx-auto w-full max-w-2xl px-4 pt-6 pb-40 min-[821px]:pb-12">
      <h1 className="font-semibold text-3xl">
        {formatTodayTitle(now, i18n.locale)}
      </h1>
      <p aria-live="polite" className="mt-1 min-h-6 text-muted-foreground">
        {topLine === "ready" ? (
          <NeedsLine count={needsCount} />
        ) : topLine === "loading" ? (
          <span
            aria-hidden="true"
            className="inline-block h-4 w-56 animate-pulse rounded bg-slate-100 align-middle dark:bg-slate-800"
          />
        ) : null}
      </p>

      <TodayBlock
        error={needsEmails.error && !chatRows.length ? needsEmails.error : null}
        loading={needsEmails.isLoading}
        onRetry={() => needsEmails.mutate()}
        title={<Trans>Needs an answer</Trans>}
      >
        <FailedNote
          busy={[...needsRetry.busy, ...chatsRetry.busy]}
          ids={needsFailedIds}
          names={failedNames}
          onRetry={(id) => {
            // A mailbox whose access is lost has nothing to read again.
            if (needsEmails.data?.failedAccountIds.includes(id))
              needsRetry.retry(id);
            if (chats.data?.failedAccountIds.includes(id)) chatsRetry.retry(id);
          }}
          retryable={(id) =>
            Boolean(
              needsEmails.data?.failedAccountIds.includes(id) ||
                chats.data?.failedAccountIds.includes(id),
            )
          }
        />
        {needsEmails.error && chatRows.length ? (
          <BlockError onRetry={() => needsEmails.mutate()} />
        ) : null}
        {needsRows.length ? (
          <RowList>
            {needsRows.map((row) => (
              <TodayRow key={row.key} {...toRow(row)} />
            ))}
          </RowList>
        ) : (
          <ReplyEmpty
            hasRule={waiting.data?.rules.toReply}
            nothing={<Trans>Nothing is waiting for your answer.</Trans>}
            onRetry={() => waiting.mutate()}
            ruleError={Boolean(waiting.error)}
            rulesHref={rulesHref}
            suppress={
              Boolean(needsEmails.error) ||
              noAllClear ||
              needsFailedIds.length > 0 ||
              Boolean(chats.error) ||
              chats.isLoading
            }
          />
        )}
        {chats.error ? <BlockError onRetry={() => chats.mutate()} /> : null}
        {needsCount.more || needsRows.length >= BLOCK_ROWS ? (
          <SeeAll href={allInboxes}>
            <Trans>See all</Trans>
          </SeeAll>
        ) : null}
      </TodayBlock>

      <TodayBlock
        error={waiting.error}
        loading={waiting.isLoading}
        onRetry={() => waiting.mutate()}
        title={<Trans>Waiting on others</Trans>}
      >
        <FailedNote
          busy={waitingRetry.busy}
          ids={waiting.data?.failedAccountIds}
          names={failedNames}
          onRetry={waitingRetry.retry}
        />
        {waitingRows.length ? (
          <RowList>
            {waitingRows.map((row) => {
              const data = waitingToRow(row);
              const late = data.late && {
                emailAccountId: row.emailAccountId,
                threadId: row.threadId,
                messageId: row.messageId,
              };
              return (
                <TodayRow
                  key={data.key}
                  {...toRow(data)}
                  actions={
                    late ? (
                      <WaitingActions
                        currentAccountId={emailAccountId}
                        emailAccountId={row.emailAccountId}
                        name={row.name}
                        onDone={() => waitingActions.finish(late)}
                        onFollowUp={() => waitingActions.followUp(late)}
                        working={waitingActions.busy.includes(
                          `${row.emailAccountId}:${row.threadId}`,
                        )}
                      />
                    ) : undefined
                  }
                  lateDays={data.late?.days}
                  time={formatWaitingTime(row.date, now, i18n.locale)}
                />
              );
            })}
          </RowList>
        ) : waiting.data?.moreAccountIds.length ? null : (
          <ReplyEmpty
            hasRule={waiting.data?.rules.awaitingReply}
            nothing={<Trans>You aren&apos;t waiting on anyone.</Trans>}
            onRetry={() => waiting.mutate()}
            ruleError={false}
            rulesHref={rulesHref}
            suppress={
              Boolean(waiting.data?.failedAccountIds.length) || noAllClear
            }
          />
        )}
        {waiting.data?.moreAccountIds.length ? (
          <BlockNote>
            <Trans>Not every email was checked.</Trans>{" "}
            <Link
              className="underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              href={allInboxes}
            >
              <Trans>See all</Trans>
            </Link>
          </BlockNote>
        ) : null}
      </TodayBlock>

      <TodayBlock
        error={meetings.error}
        loading={meetings.isLoading}
        onRetry={() => meetings.mutate()}
        title={<Trans>Today</Trans>}
      >
        {meetings.data && !meetings.data.hasCalendar && !noAllClear ? (
          <BlockNote>
            <Link
              className="underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              href={prefixPath(emailAccountId, "/calendars")}
            >
              <Trans>Link a calendar to see your meetings</Trans>
            </Link>
          </BlockNote>
        ) : (
          <>
            {meetings.data?.someUnreadable ? (
              <BlockNote>
                <CalendarFailed
                  failed={meetings.data.failedCalendars}
                  names={failedNames}
                />{" "}
                <Button
                  disabled={meetingsRetry.busy.length > 0}
                  onClick={() => retryCalendars()}
                  size="sm"
                  variant="ghost"
                >
                  <Trans>Try again</Trans>
                </Button>
              </BlockNote>
            ) : null}
            {split.today.length ? (
              <MeetingList
                meetings={split.today}
                now={now}
                displays={displays}
              />
            ) : meetings.data?.someUnreadable || noAllClear ? null : (
              <BlockNote>
                <Trans>No meetings today.</Trans>
              </BlockNote>
            )}
          </>
        )}
      </TodayBlock>

      {meetings.data?.hasCalendar ? (
        <TodayBlock
          error={null}
          loading={false}
          onRetry={() => undefined}
          title={<Trans>Coming up</Trans>}
        >
          {split.comingUp.length ? (
            <MeetingList
              meetings={split.comingUp}
              now={now}
              displays={displays}
            />
          ) : meetings.data.someUnreadable || noAllClear ? null : (
            <BlockNote>
              <Trans>Nothing in the next week.</Trans>
            </BlockNote>
          )}
        </TodayBlock>
      ) : null}

      <TodayBlock
        error={newEmails.error}
        loading={newEmails.isLoading || (!newPick && !newEmails.error)}
        onRetry={() => newEmails.mutate()}
        title={<Trans>New emails</Trans>}
      >
        <FailedNote
          busy={newRetry.busy}
          ids={newEmails.data?.failedAccountIds}
          names={failedNames}
          onRetry={newRetry.retry}
        />
        {newPick?.shown.length ? (
          <RowList>
            {newPick.shown.map((thread) => {
              const data = threadToRow(thread, ownAddresses);
              return <TodayRow key={data.key} {...toRow(data)} />;
            })}
          </RowList>
        ) : newEmails.data?.failedAccountIds.length ||
          noAllClear ||
          newPick?.canWaitIsAtLeast ? null : (
          <BlockNote>
            <Trans>No new emails.</Trans>
          </BlockNote>
        )}
        {newPick?.canWait ? (
          <SeeAll href={allInboxes}>
            {newPick.canWaitIsAtLeast ? (
              <Trans>
                More than {newPick.canWait} other emails can wait. See them
              </Trans>
            ) : (
              <Plural
                one="# other email can wait. See it"
                other="# other emails can wait. See them"
                value={newPick.canWait}
              />
            )}
          </SeeAll>
        ) : null}
      </TodayBlock>
    </main>
  );
}

function mergeWaitingOfOne(
  ...args: Parameters<typeof mergeWaiting>
): ReturnType<typeof mergeWaiting> {
  const merged = mergeWaiting(...args);
  ignoreWaitingRead(merged);
  return merged;
}

function NeedsLine({ count }: { count: ReturnType<typeof countNeedsAnswer> }) {
  if (count.more) return <Trans>More than five things need you today.</Trans>;
  return (
    <Plural
      _2="Two things need you today."
      _3="Three things need you today."
      _4="Four things need you today."
      _5="Five things need you today."
      one="One thing needs you today."
      other="# things need you today."
      value={count.count}
      _0="Nothing needs you right now."
    />
  );
}

function ReplyEmpty({
  hasRule,
  nothing,
  onRetry,
  ruleError,
  rulesHref,
  suppress,
}: {
  hasRule: boolean | undefined;
  nothing: ReactNode;
  onRetry: () => void;
  ruleError: boolean;
  rulesHref: string;
  suppress: boolean;
}) {
  if (suppress) return null;
  if (ruleError) return <BlockError onRetry={onRetry} />;
  if (hasRule === undefined) return null;
  if (!hasRule) {
    return (
      <BlockNote>
        <Trans>Raven Elite can find emails that wait for you.</Trans>{" "}
        <Link
          className="underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          href={rulesHref}
        >
          <Trans>Open Rules and assistant</Trans>
        </Link>
      </BlockNote>
    );
  }
  return <BlockNote>{nothing}</BlockNote>;
}

function FailedNote({
  busy,
  ids,
  names,
  onRetry,
  retryable = () => true,
}: {
  busy: string[];
  ids: string[] | undefined;
  names: (ids: string[] | undefined) => string;
  onRetry: (id: string) => void;
  retryable?: (id: string) => boolean;
}) {
  if (!ids?.length) return null;
  const list = names(ids);
  const again = ids.filter(retryable);
  return (
    <BlockNote>
      <Trans>Couldn&apos;t read {list}. The others are shown.</Trans>{" "}
      {again.length ? (
        <Button
          disabled={again.some((id) => busy.includes(id))}
          onClick={() => {
            for (const id of again) onRetry(id);
          }}
          size="sm"
          variant="ghost"
        >
          <Trans>Try again</Trans>
        </Button>
      ) : null}
    </BlockNote>
  );
}

function CalendarFailed({
  failed,
  names,
}: {
  failed: { emailAccountId: string }[] | undefined;
  names: (ids: string[] | undefined) => string;
}) {
  if (!failed?.length)
    return <Trans>One calendar couldn&apos;t be read.</Trans>;
  const list = names([...new Set(failed.map((item) => item.emailAccountId))]);
  return <Trans>Couldn&apos;t read the calendar of {list}.</Trans>;
}

function RowList({ children }: { children: ReactNode }) {
  return <ul className="rounded-lg border border-border">{children}</ul>;
}

function SeeAll({ href, children }: { href: string; children: ReactNode }) {
  return (
    <Link
      className="mt-2 flex min-h-11 items-center px-3 text-blue-600 text-sm underline-offset-2 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring dark:text-blue-400"
      href={href}
    >
      {children}
    </Link>
  );
}

function MeetingList({
  meetings,
  now,
  displays,
}: {
  meetings: MeetingView[];
  now: Date;
  displays: Record<string, TodayRowProps["mailbox"]>;
}) {
  const { i18n } = useLingui();
  const shown = meetings.slice(0, BLOCK_ROWS);
  return (
    <>
      <RowList>
        {shown.map((meeting) => (
          <TodayRow
            external
            href={meeting.url ?? meeting.joinUrl}
            join={meeting.url ? meeting.joinUrl : undefined}
            key={`${meeting.emailAccountId}:${meeting.id}:${meeting.start}`}
            mailbox={displays[meeting.emailAccountId]}
            now={meeting.isNow}
            time={
              meeting.isAllDay
                ? undefined
                : formatMeetingTime(meeting, now, i18n.locale)
            }
            title={meeting.title}
          />
        ))}
      </RowList>
      {meetings.length > shown.length ? (
        <BlockNote>
          <Trans>and {meetings.length - shown.length} more</Trans>
        </BlockNote>
      ) : null}
    </>
  );
}

function formatMeetingTime(meeting: MeetingView, now: Date, locale: string) {
  const start = new Date(meeting.start);
  const clock = formatClock(start, locale);
  const sameDay = start.toDateString() === now.toDateString();
  return sameDay ? clock : `${formatRowTime(start, now, locale)}, ${clock}`;
}

/** A waiting row from today shows its time; an older one shows its date. */
function formatWaitingTime(date: string, now: Date, locale: string) {
  const sent = new Date(date);
  if (now.getTime() - sent.getTime() < 86_400_000)
    return formatRowTime(sent, now, locale);
  return new Intl.DateTimeFormat(locale, {
    day: "numeric",
    month: "short",
  }).format(sent);
}

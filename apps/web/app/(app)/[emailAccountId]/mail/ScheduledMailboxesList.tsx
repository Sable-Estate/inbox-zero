"use client";

import { Trans, useLingui } from "@lingui/react/macro";
import useSWR, { useSWRConfig } from "swr";
import { useMailboxDisplays } from "@/app/(app)/[emailAccountId]/mail/MailboxDisplayContext";
import { loadScheduledForMailboxes } from "@/app/(app)/[emailAccountId]/mail/scheduled-for-mailboxes";
import { LoadingContent } from "@/components/LoadingContent";
import { formatDayAtTime } from "@/utils/date";

/** Scheduled emails of every joined mailbox in one list, soonest first. */
export function ScheduledMailboxesList({
  accountIds,
}: {
  accountIds: string[];
}) {
  const { t, i18n } = useLingui();
  const { fetcher } = useSWRConfig();
  const displays = useMailboxDisplays();
  const { data, isLoading, error } = useSWR(
    fetcher ? ["scheduled-for-mailboxes", ...accountIds] : null,
    () => loadScheduledForMailboxes(accountIds, fetcher as never),
  );
  const failedNames = (data?.failedAccountIds ?? []).map(
    (id) => displays[id]?.name ?? id,
  );

  return (
    <div className="min-h-0 flex-1 overflow-y-auto">
      {failedNames.length ? (
        <p className="px-4 py-2 text-destructive text-xs" role="alert">
          <Trans>
            Couldn't load scheduled emails of: {failedNames.join(", ")}
          </Trans>
        </p>
      ) : null}
      <LoadingContent loading={isLoading} error={error}>
        {data?.rows.length === 0 ? (
          <div className="px-6 py-12 text-center text-muted-foreground text-sm">
            <Trans>Nothing scheduled.</Trans>
          </div>
        ) : (
          <ul aria-label={t`Scheduled emails`}>
            {data?.rows.map(({ accountId, row }) => (
              <li
                className="flex items-center gap-3 border-border border-b px-4 py-3"
                key={`${accountId}:${row.id}`}
              >
                <div className="min-w-0 flex-1">
                  <p className="truncate font-medium text-sm">
                    {row.subject?.trim() || t`(no subject)`}
                  </p>
                  <p className="truncate text-muted-foreground text-xs">
                    {row.to?.trim() || t`No recipient`}
                  </p>
                </div>
                <span className="inline-flex shrink-0 items-center gap-1.5 text-muted-foreground text-xs">
                  <span
                    aria-hidden
                    className="size-2 rounded-[2px]"
                    style={{
                      backgroundColor: displays[accountId]?.color.value,
                    }}
                  />
                  {displays[accountId]?.name}
                </span>
                <span className="shrink-0 text-muted-foreground text-xs">
                  {formatDayAtTime(new Date(row.sendAt), i18n)}
                </span>
              </li>
            ))}
          </ul>
        )}
      </LoadingContent>
    </div>
  );
}

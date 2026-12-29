"use client";

import { Trans } from "@lingui/react/macro";
import { useMailboxDisplays } from "@/app/(app)/[emailAccountId]/mail/MailboxDisplayContext";
import { Button } from "@/components/ui/button";

/** One line for each mailbox of "All inboxes" that couldn't be loaded; the others still show. */
export function FailedMailboxesNote({
  failedAccountIds,
  onRetry,
}: {
  failedAccountIds: string[];
  onRetry: () => void;
}) {
  const displays = useMailboxDisplays();
  return (
    <>
      {failedAccountIds.map((id) => {
        const name = displays[id]?.name ?? id;
        return (
          <div
            className="flex items-center gap-2 border-border border-b bg-amber-50 px-3 py-1.5 text-amber-900 text-xs dark:bg-amber-950/30 dark:text-amber-200"
            key={id}
            role="alert"
          >
            <span className="min-w-0 flex-1 truncate">
              <Trans>{name} couldn&apos;t be loaded</Trans>
            </span>
            <Button onClick={onRetry} size="xs-2" variant="ghost">
              <Trans>Try again</Trans>
            </Button>
          </div>
        );
      })}
    </>
  );
}

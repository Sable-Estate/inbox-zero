"use client";

import { Trans } from "@lingui/react/macro";
import { useMailboxDisplays } from "@/app/(app)/[emailAccountId]/mail/MailboxDisplayContext";

export function SnoozedListNote({
  failedAccountIds,
}: {
  failedAccountIds: string[];
}) {
  const displays = useMailboxDisplays();
  const failedNames = failedAccountIds.map((id) => displays[id]?.name ?? id);
  return (
    <p
      className="border-border border-b px-4 py-2 text-muted-foreground text-xs"
      role="status"
    >
      <Trans>Shows what was snoozed here, with the time it comes back.</Trans>
      {failedNames.length ? (
        <>
          {" "}
          <Trans>
            Couldn't read the snooze times of: {failedNames.join(", ")}
          </Trans>
        </>
      ) : null}
    </p>
  );
}

import { useLingui } from "@lingui/react/macro";
import { toastError, toastSuccess } from "@/components/Toast";
import { endSnoozeWithUndo } from "@/app/(app)/[emailAccountId]/mail/snoozed-until";

const UNDO_TOAST_MS = 8000;

/** Back to inbox now: ends the snooze in the given mailbox, and the toast's Undo snoozes it again for the old time. */
export function useEndSnooze({
  untilByKey,
  refresh,
}: {
  untilByKey: Map<string, Date> | undefined;
  refresh: () => Promise<unknown>;
}) {
  const { t } = useLingui();
  return async (accountId: string, threadId: string, key: string) => {
    try {
      const { undo } = await endSnoozeWithUndo({
        accountId,
        threadId,
        until: untilByKey?.get(key),
      });
      await refresh();
      if (!undo) return;
      toastSuccess({
        description: t`Back in your inbox`,
        duration: UNDO_TOAST_MS,
        action: {
          label: t`Undo`,
          onClick: async () => {
            try {
              if (await undo()) await refresh();
            } catch {
              toastError({ description: t`Couldn't snooze it again` });
            }
          },
        },
      });
    } catch {
      toastError({ description: t`Couldn't move it back to the inbox` });
    }
  };
}

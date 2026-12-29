"use client";

import {
  ArchiveIcon,
  ArchiveRestoreIcon,
  ClockIcon,
  Trash2Icon,
} from "lucide-react";
import { useLingui } from "@lingui/react/macro";

export type ThreadRowAction =
  | "archive"
  | "snooze"
  | "trash"
  | "unsnooze"
  | "putBack";

/** Archive, Snooze and Delete shown in place of a row's date while it is pointed at. */
export function ThreadRowActions({
  onAction,
  snoozed = false,
  putBack = false,
}: {
  onAction: (action: ThreadRowAction) => void;
  /** In the Snoozed list the one action is ending the snooze. */
  snoozed?: boolean;
  /** In Trash or Spam the one action is putting the mail back into the inbox. */
  putBack?: boolean;
}) {
  const { t } = useLingui();
  if (snoozed) {
    return (
      <button
        className="inline-flex h-7 items-center rounded-md px-2 text-muted-foreground text-xs hover:bg-muted hover:text-foreground focus-visible:bg-muted"
        onClick={(event) => {
          event.stopPropagation();
          onAction("unsnooze");
        }}
        type="button"
      >
        {t`Back to inbox now`}
      </button>
    );
  }
  const actions = putBack
    ? ([
        { action: "putBack", label: t`Put back`, Icon: ArchiveRestoreIcon },
      ] as const)
    : ([
        { action: "archive", label: t`Archive`, Icon: ArchiveIcon },
        { action: "snooze", label: t`Snooze`, Icon: ClockIcon },
        { action: "trash", label: t`Delete`, Icon: Trash2Icon },
      ] as const);

  return (
    <>
      {actions.map(({ action, label, Icon }) => (
        <button
          aria-label={label}
          className="inline-flex size-7 items-center justify-center rounded-md text-muted-foreground hover:bg-muted hover:text-foreground focus-visible:bg-muted focus-visible:text-foreground"
          key={action}
          onClick={(event) => {
            event.stopPropagation();
            onAction(action);
          }}
          title={label}
          type="button"
        >
          <Icon aria-hidden className="size-4" />
        </button>
      ))}
    </>
  );
}

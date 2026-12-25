"use client";

import { ArchiveIcon, ClockIcon, Trash2Icon } from "lucide-react";
import { useLingui } from "@lingui/react/macro";

export type ThreadRowAction = "archive" | "snooze" | "trash";

/** Archive, Snooze and Delete shown in place of a row's date while it is pointed at. */
export function ThreadRowActions({
  onAction,
}: {
  onAction: (action: ThreadRowAction) => void;
}) {
  const { t } = useLingui();
  const actions = [
    { action: "archive", label: t`Archive`, Icon: ArchiveIcon },
    { action: "snooze", label: t`Snooze`, Icon: ClockIcon },
    { action: "trash", label: t`Delete`, Icon: Trash2Icon },
  ] as const;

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

"use client";

import { useLingui } from "@lingui/react/macro";
import { ClockIcon } from "lucide-react";
import { Tooltip } from "@/components/Tooltip";
import { buttonVariants } from "@/components/ui/button";
import { touchTarget } from "@/components/email-list/touch-target";

export function SnoozeButton({
  onClick,
  compactClassName,
  touchClassName = touchTarget,
}: {
  onClick: () => void;
  compactClassName?: string;
  touchClassName?: string;
}) {
  const { t } = useLingui();
  const label = t`Snooze`;

  return (
    <Tooltip hide={!compactClassName} shortcuts={["snooze"]}>
      <button
        type="button"
        aria-label={label}
        aria-haspopup="dialog"
        className={
          compactClassName ??
          buttonVariants({
            size: "xs-2",
            variant: "ghost",
            className: `gap-1.5 ${touchClassName}`,
          })
        }
        onClick={onClick}
      >
        <ClockIcon className="size-3.5" />
        {!compactClassName && label}
      </button>
    </Tooltip>
  );
}

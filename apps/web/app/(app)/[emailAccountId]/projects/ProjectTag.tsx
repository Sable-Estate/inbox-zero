"use client";

import { Trans } from "@lingui/react/macro";
import { cn } from "@/utils";

export function ProjectTag({ kind }: { kind: "project" | "legal" }) {
  return (
    <span
      className={cn(
        "inline-flex shrink-0 items-center rounded-full px-2 py-0.5 text-xs font-medium",
        kind === "legal"
          ? "bg-purple-100 text-purple-800 dark:bg-purple-950 dark:text-purple-200"
          : "bg-blue-100 text-blue-800 dark:bg-blue-950 dark:text-blue-200",
      )}
    >
      {kind === "legal" ? <Trans>Legal case</Trans> : <Trans>Project</Trans>}
    </span>
  );
}

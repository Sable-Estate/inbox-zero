import { Trans } from "@lingui/react/macro";
import { Button } from "@/components/ui/button";

export function FolderListProblemNote({
  problem,
  onRetry,
}: {
  problem: "more" | "stale" | undefined;
  onRetry: () => void;
}) {
  if (!problem) return null;
  return (
    <div
      className="flex items-center gap-2 border-border border-b bg-amber-50 px-3 py-1.5 text-amber-900 text-xs dark:bg-amber-950/30 dark:text-amber-200"
      role="alert"
    >
      <span className="min-w-0 flex-1">
        {problem === "more" ? (
          <Trans>Couldn&apos;t load more of this folder</Trans>
        ) : (
          <Trans>
            Couldn&apos;t refresh this list, so it may be out of date
          </Trans>
        )}
      </span>
      <Button onClick={onRetry} size="xs-2" variant="ghost">
        <Trans>Try again</Trans>
      </Button>
    </div>
  );
}

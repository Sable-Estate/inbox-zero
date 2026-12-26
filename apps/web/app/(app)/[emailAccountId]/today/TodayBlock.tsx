"use client";

import { useId, type ReactNode } from "react";
import { Trans } from "@lingui/react/macro";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";

export function TodayBlock({
  title,
  loading,
  error,
  onRetry,
  children,
}: {
  title: ReactNode;
  loading: boolean;
  error: unknown;
  onRetry: () => void;
  children?: ReactNode;
}) {
  const headingId = useId();
  return (
    <section aria-labelledby={headingId} className="mt-8">
      <h2 className="font-semibold text-base" id={headingId}>
        {title}
      </h2>
      <div className="mt-2">
        {loading ? (
          <GreyRows />
        ) : error ? (
          <BlockError onRetry={onRetry} />
        ) : (
          children
        )}
      </div>
    </section>
  );
}

export function BlockError({ onRetry }: { onRetry: () => void }) {
  return (
    <p
      className="flex min-h-11 items-center gap-2 text-muted-foreground text-sm"
      role="alert"
    >
      <span>
        <Trans>This couldn&apos;t be loaded.</Trans>
      </span>
      <Button onClick={onRetry} size="sm" variant="ghost">
        <Trans>Try again</Trans>
      </Button>
    </p>
  );
}

export function BlockNote({ children }: { children: ReactNode }) {
  return (
    <p className="min-h-11 py-3 text-muted-foreground text-sm">{children}</p>
  );
}

function GreyRows() {
  return (
    <div aria-hidden="true" className="space-y-2">
      {[0, 1, 2].map((row) => (
        <Skeleton className="h-14 w-full" key={row} />
      ))}
    </div>
  );
}

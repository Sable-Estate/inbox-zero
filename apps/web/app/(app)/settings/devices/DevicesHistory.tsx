"use client";

import { Trans, useLingui } from "@lingui/react/macro";
import { useState } from "react";
import useSWRInfinite from "swr/infinite";
import { Button } from "@/components/ui/button";
import type { DevicesHistoryResponse } from "@/app/api/user/devices/history/route";
import {
  getDeviceLabel,
  getEventText,
  getMethodText,
} from "@/app/(app)/settings/devices/device-text";

// Loaded only once opened: the history is long and rarely wanted.
export function DevicesHistory() {
  const [open, setOpen] = useState(false);

  return (
    <details
      className="space-y-2"
      onToggle={(event) => setOpen(event.currentTarget.open)}
    >
      <summary className="cursor-pointer text-lg font-semibold max-[820px]:min-h-11">
        <Trans>Earlier sign-ins and apps</Trans>
      </summary>
      {open && <HistoryRows />}
    </details>
  );
}

function HistoryRows() {
  const { i18n } = useLingui();
  const { data, error, size, setSize, isLoading, isValidating } =
    useSWRInfinite<DevicesHistoryResponse>((_index, previous) =>
      previous && !previous.nextCursor
        ? null
        : `/api/user/devices/history${
            previous?.nextCursor
              ? `?cursor=${encodeURIComponent(previous.nextCursor)}`
              : ""
          }`,
    );
  const items = data?.flatMap((page) => page.items) ?? [];
  const hasMore = Boolean(data?.at(-1)?.nextCursor);

  if (error && items.length === 0) {
    return (
      <p className="text-sm text-muted-foreground">
        <Trans>Couldn't load the history. Try again later.</Trans>
      </p>
    );
  }
  if (!isLoading && items.length === 0) {
    return (
      <p className="py-3 text-sm text-muted-foreground">
        <Trans>Nothing here yet.</Trans>
      </p>
    );
  }

  return (
    <div className="space-y-3">
      <ul className="divide-y">
        {items.map((item) => (
          <li key={item.id} className="py-3">
            <p className="font-medium">{getEventText(i18n, item.event)}</p>
            <p className="text-sm text-muted-foreground">
              {[
                new Intl.DateTimeFormat(i18n.locale, {
                  dateStyle: "medium",
                  timeStyle: "short",
                }).format(new Date(item.at)),
                item.appName,
                getMethodText(i18n, item.method),
                item.device.kind === "unknown"
                  ? null
                  : getDeviceLabel(i18n, item.device),
                item.ipAddress,
              ]
                .filter(Boolean)
                .join(" · ")}
            </p>
          </li>
        ))}
      </ul>
      {hasMore && (
        <Button
          variant="outline"
          size="sm"
          className="max-[820px]:h-11 max-[820px]:w-full"
          disabled={isValidating}
          onClick={() => setSize(size + 1)}
        >
          <Trans>Show more</Trans>
        </Button>
      )}
    </div>
  );
}

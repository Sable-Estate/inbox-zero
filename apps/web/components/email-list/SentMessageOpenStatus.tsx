"use client";

import type { I18n } from "@lingui/core";
import { msg, plural } from "@lingui/core/macro";
import { useLingui } from "@lingui/react/macro";
import { CheckCheckIcon } from "lucide-react";
import { formatDistanceToNow } from "date-fns/formatDistanceToNow";
import { Tooltip } from "@/components/Tooltip";
import { cn } from "@/utils";
import { getDateFnsLocale } from "@/utils/i18n/date-fns-locale";

export type SentMessageOpenState = {
  firstOpenedAt: string | null;
  lastOpenedAt: string | null;
  openCount: number;
  autoLoadedAt?: string | null;
};

export function SentMessageOpenStatus({
  compact = false,
  open,
  recipientCount = 1,
}: {
  compact?: boolean;
  open: SentMessageOpenState;
  /** The picture is the same for every recipient, so with more than one we never say who. */
  recipientCount?: number;
}) {
  const { i18n } = useLingui();
  const { text, hint } = describeSentMessageOpen(open, recipientCount, i18n);
  const detail = (
    <>
      {text}
      {hint ? <span className="block text-xs opacity-80">{hint}</span> : null}
    </>
  );
  const opened = Boolean(open.firstOpenedAt);

  if (compact && !opened) return null;

  return (
    <Tooltip contentComponent={detail}>
      <span
        className={cn(
          "inline-flex shrink-0 items-center",
          opened
            ? "text-emerald-600 dark:text-emerald-400"
            : "text-muted-foreground",
        )}
      >
        <CheckCheckIcon aria-hidden className="size-3.5" />
        <span className="sr-only">{detail}</span>
      </span>
    </Tooltip>
  );
}

function describeSentMessageOpen(
  open: SentMessageOpenState,
  recipientCount: number,
  i18n: I18n,
): { text: string; hint?: string } {
  const firstOpenedAt = parseDate(open.firstOpenedAt);
  if (!firstOpenedAt) {
    if (open.autoLoadedAt) {
      return { text: i18n._(msg`Delivered. Can't tell if it was read`) };
    }
    return {
      text: i18n._(msg`No open seen`),
      hint: i18n._(msg`Some mail apps don't report it`),
    };
  }

  const formatRelative = (date: Date) =>
    formatDistanceToNow(date, {
      addSuffix: true,
      locale: getDateFnsLocale(i18n.locale),
    });

  const multiple = recipientCount > 1;

  if (open.openCount > 1) {
    const lastOpened = formatRelative(
      parseDate(open.lastOpenedAt) ?? firstOpenedAt,
    );
    return {
      text: multiple
        ? i18n._(
            msg`${plural(open.openCount, {
              one: `Opened by someone # time · Last opened ${lastOpened}`,
              other: `Opened by someone # times · Last opened ${lastOpened}`,
            })}`,
          )
        : i18n._(
            msg`${plural(open.openCount, {
              one: `Opened # time · Last opened ${lastOpened}`,
              other: `Opened # times · Last opened ${lastOpened}`,
            })}`,
          ),
    };
  }

  const firstOpened = formatRelative(firstOpenedAt);
  return {
    text: multiple
      ? i18n._(msg`Opened by someone ${firstOpened}`)
      : i18n._(msg`Opened ${firstOpened}`),
  };
}

function parseDate(value: string | null) {
  if (!value) return null;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
}

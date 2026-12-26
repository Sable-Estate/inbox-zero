"use client";

import type { I18n } from "@lingui/core";
import { msg, plural } from "@lingui/core/macro";
import { useLingui } from "@lingui/react/macro";
import { CheckCheckIcon, CircleAlertIcon } from "lucide-react";
import { formatDistanceToNow } from "date-fns/formatDistanceToNow";
import { Tooltip } from "@/components/Tooltip";
import { cn } from "@/utils";
import { getDateFnsLocale } from "@/utils/i18n/date-fns-locale";
import {
  pickSentMessageStatus,
  type SentSign,
} from "@/utils/email/sent-message-status/sent-message-status";

export type SentMessageOpenState = {
  firstOpenedAt: string | null;
  lastOpenedAt: string | null;
  openCount: number;
  autoLoadedAt?: string | null;
  fileFirstOpenedAt?: string | null;
  fileLastOpenedAt?: string | null;
  fileOpenCount?: number;
};

export function SentMessageOpenStatus({
  compact = false,
  open,
  notDeliveredAt,
  notDeliveredToSome,
  repliedAt,
  recipientCount = 1,
}: {
  compact?: boolean;
  open?: SentMessageOpenState | null;
  /** Known from the conversation, so also shown with read status off. */
  notDeliveredAt?: string | null;
  /** Set when only some recipients failed; the address is there when it is known. */
  notDeliveredToSome?: { address?: string } | null;
  repliedAt?: string | null;
  /** The picture is the same for every recipient, so with more than one we never say who. */
  recipientCount?: number;
}) {
  const { i18n } = useLingui();
  const status = pickSentMessageStatus({ open, notDeliveredAt, repliedAt });
  if (!status) return null;
  if (compact && status.sign !== "fileOpened" && status.sign !== "opened") {
    return null;
  }

  const context = {
    open,
    recipientCount,
    notDeliveredAt,
    notDeliveredToSome,
    repliedAt,
    i18n,
  };
  const partial = status.sign === "notDelivered" && Boolean(notDeliveredToSome);
  const described = describeSign(status.sign, context);
  const others = status.others.map(
    (other) => describeSign(other.sign, context, true).text,
  );
  // With only some recipients failed, the answers of the others sit beside it.
  const text = partial
    ? [described.text, ...others].join(" · ")
    : described.text;
  const hint = described.hint;
  const hints = partial
    ? []
    : [hint, ...others].filter((line): line is string => Boolean(line));
  const detail = (
    <>
      {text}
      {hints.map((line) => (
        <span className="block text-xs opacity-80" key={line}>
          {line}
        </span>
      ))}
    </>
  );
  const warning = status.sign === "notDelivered";
  const Icon = warning ? CircleAlertIcon : CheckCheckIcon;

  return (
    <Tooltip contentComponent={detail}>
      <span
        className={cn(
          "inline-flex shrink-0 items-center",
          warning && "text-amber-600 dark:text-amber-400",
          !warning &&
            (status.sign === "fileOpened" ||
            status.sign === "opened" ||
            status.sign === "replied"
              ? "text-emerald-600 dark:text-emerald-400"
              : "text-muted-foreground"),
        )}
      >
        <Icon aria-hidden className="size-3.5" />
        <span className="sr-only">{detail}</span>
      </span>
    </Tooltip>
  );
}

type DescribeContext = {
  open?: SentMessageOpenState | null;
  notDeliveredAt?: string | null;
  notDeliveredToSome?: { address?: string } | null;
  repliedAt?: string | null;
  recipientCount: number;
  i18n: I18n;
};

function describeSign(
  sign: SentSign,
  {
    open,
    notDeliveredAt,
    notDeliveredToSome,
    repliedAt,
    recipientCount,
    i18n,
  }: DescribeContext,
  inHint = false,
): { text: string; hint?: string } {
  const formatRelative = (value: string | null | undefined) => {
    const date = parseDate(value ?? null);
    return date
      ? formatDistanceToNow(date, {
          addSuffix: true,
          locale: getDateFnsLocale(i18n.locale),
        })
      : "";
  };
  const multiple = recipientCount > 1;

  if (sign === "notDelivered") {
    if (inHint) {
      return {
        text: i18n._(msg`Not delivered ${formatRelative(notDeliveredAt)}`),
      };
    }
    if (notDeliveredToSome) {
      const address = notDeliveredToSome.address;
      return {
        text: address
          ? i18n._(msg`Not delivered to ${address}`)
          : i18n._(msg`Not delivered to everyone`),
      };
    }
    return { text: i18n._(msg`Not delivered`) };
  }
  if (sign === "replied") {
    return { text: i18n._(msg`Replied ${formatRelative(repliedAt)}`) };
  }
  if (sign === "fileOpened") {
    const count = open?.fileOpenCount ?? 1;
    if (count > 1) {
      const lastOpened = formatRelative(
        open?.fileLastOpenedAt ?? open?.fileFirstOpenedAt,
      );
      return {
        text: multiple
          ? i18n._(
              msg`${plural(count, {
                one: `File opened by someone # time · Last opened ${lastOpened}`,
                other: `File opened by someone # times · Last opened ${lastOpened}`,
              })}`,
            )
          : i18n._(
              msg`${plural(count, {
                one: `File opened # time · Last opened ${lastOpened}`,
                other: `File opened # times · Last opened ${lastOpened}`,
              })}`,
            ),
      };
    }
    const firstOpened = formatRelative(open?.fileFirstOpenedAt);
    return {
      text: multiple
        ? i18n._(msg`File opened by someone ${firstOpened}`)
        : i18n._(msg`File opened ${firstOpened}`),
    };
  }
  if (sign === "delivered") {
    return { text: i18n._(msg`Delivered. Can't tell if it was read`) };
  }
  if (sign === "noOpenSeen" || !open) {
    return {
      text: i18n._(msg`No open seen`),
      hint: i18n._(msg`Some mail apps don't report it`),
    };
  }

  if (open.openCount > 1) {
    const lastOpened = formatRelative(open.lastOpenedAt ?? open.firstOpenedAt);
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

  const firstOpened = formatRelative(open.firstOpenedAt);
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

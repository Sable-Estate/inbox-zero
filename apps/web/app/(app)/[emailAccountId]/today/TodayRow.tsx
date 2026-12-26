"use client";

import Link from "next/link";
import { Plural, Trans } from "@lingui/react/macro";
import type { ReactNode } from "react";
import type { MailboxDisplay } from "@/utils/mailbox/mailbox-display";

export type TodayRowProps = {
  /** Absent for a meeting with no https link: the row is then plain text. */
  href?: string;
  /** An outside address: opens in a new tab. */
  external?: boolean;
  title: string;
  time?: string;
  now?: boolean;
  detail?: string;
  mailbox?: MailboxDisplay;
  join?: string;
  /** Calendar days without an answer, once an email is late. */
  lateDays?: number;
  /** Buttons for the row, outside its link. */
  actions?: ReactNode;
};

export function TodayRow({
  href,
  external,
  title,
  time,
  now,
  detail,
  mailbox,
  join,
  lateDays,
  actions,
}: TodayRowProps) {
  const link =
    "flex min-h-11 flex-col justify-center gap-0.5 px-3 py-2 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring";
  const body = (
    <>
      <span className="flex items-baseline gap-2">
        <span className="min-w-0 flex-1 truncate font-medium text-sm">
          {title}
        </span>
        {now ? (
          <span className="shrink-0 rounded-full bg-blue-600 px-2 py-0.5 text-white text-xs">
            <Trans>Now</Trans>
          </span>
        ) : null}
        {time ? (
          <span className="shrink-0 text-muted-foreground text-xs tabular-nums">
            {time}
          </span>
        ) : null}
      </span>
      {detail ? (
        <span className="truncate text-muted-foreground text-sm">{detail}</span>
      ) : null}
      {lateDays !== undefined ? (
        <span className="font-medium text-amber-700 text-xs dark:text-amber-400">
          <Plural
            one="No reply after # day"
            other="No reply after # days"
            value={lateDays}
          />
        </span>
      ) : null}
      {mailbox ? (
        <span className="flex items-center gap-1.5 text-muted-foreground text-xs">
          <span
            aria-hidden="true"
            className="size-2 shrink-0 rounded-full"
            style={{ backgroundColor: mailbox.color.value }}
          />
          <span className="truncate">{mailbox.name}</span>
        </span>
      ) : null}
    </>
  );
  return (
    <li className="flex flex-col border-border border-b last:border-b-0 hover:bg-accent/50 sm:flex-row sm:items-center">
      <div className="min-w-0 flex-1">
        {!href ? (
          <div className={link}>{body}</div>
        ) : external ? (
          <a
            className={link}
            href={href}
            rel="noopener noreferrer"
            target="_blank"
          >
            {body}
          </a>
        ) : (
          <Link className={link} href={href}>
            {body}
          </Link>
        )}
      </div>
      {actions ? (
        <div className="flex shrink-0 gap-2 px-3 pb-2 sm:py-0 sm:pl-0">
          {actions}
        </div>
      ) : null}
      {join ? (
        <a
          className="mr-3 shrink-0 rounded-md px-2 py-1 text-blue-600 text-xs hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring dark:text-blue-400"
          href={join}
          rel="noopener noreferrer"
          target="_blank"
        >
          <Trans>Join</Trans>
        </a>
      ) : null}
    </li>
  );
}

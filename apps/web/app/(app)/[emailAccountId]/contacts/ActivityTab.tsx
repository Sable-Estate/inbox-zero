"use client";

import Link from "next/link";
import { Trans, useLingui } from "@lingui/react/macro";
import {
  CalendarIcon,
  FileIcon,
  MailIcon,
  MessageSquareIcon,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import type { ActivityRow } from "@/utils/people/rows";
import { cn } from "@/utils";
import { formatWhen } from "../storage/file-list";
import { usePaged } from "./use-paged";

type Kind = "timeline" | "emails" | "files";

// Everything, Emails (by conversation) and Files: pages of 50, newest first.
export function ActivityTab({
  contactId,
  kind,
  first,
  isPhone,
}: {
  contactId: string;
  kind: Kind;
  first: string;
  isPhone: boolean;
}) {
  const list = usePaged<ActivityRow>(
    `/api/user/people/${encodeURIComponent(contactId)}/${kind}`,
  );
  const { rows, status } = list;
  const groups = kind === "emails" ? byConversation(rows) : null;

  return (
    <div>
      {status === "loading" && (
        <p className="px-4 py-4 text-sm text-muted-foreground">
          <Trans>Loading…</Trans>
        </p>
      )}
      {status === "unavailable" && (
        <p className="px-4 py-4 text-sm text-muted-foreground">
          <Trans>This page isn&apos;t available</Trans>
        </p>
      )}
      {status === "unreachable" && (
        <div
          role="status"
          className="flex items-center gap-2 border-b border-border bg-muted/40 px-4 py-2 text-sm"
        >
          <span className="min-w-0 flex-1">
            <Trans>Contacts can&apos;t be reached right now</Trans>
          </span>
          <Button
            variant="outline"
            size="sm"
            onClick={list.retry}
            className={cn(isPhone && "min-h-[44px]")}
          >
            <Trans>Try again</Trans>
          </Button>
        </div>
      )}
      {status === "ok" && list.omitted > 0 && (
        <p className="border-b border-border bg-muted/40 px-4 py-2 text-sm text-muted-foreground">
          <Trans>Some shared items couldn&apos;t be loaded.</Trans>
        </p>
      )}
      {status === "ok" && rows.length === 0 && !list.hasMore && (
        <p className="px-4 py-4 text-sm text-muted-foreground">
          <Empty kind={kind} />
        </p>
      )}
      {groups
        ? groups.map((group) =>
            group.length === 1 ? (
              <Row
                key={group[0].key}
                row={group[0]}
                first={first}
                isPhone={isPhone}
              />
            ) : (
              <div key={group[0].key}>
                <p className="border-b border-border bg-muted/40 px-4 py-1.5 text-xs text-muted-foreground">
                  <Trans>
                    {group.length} emails · {formatWhen(group[0].date)}
                  </Trans>
                </p>
                {group.map((row) => (
                  <Row
                    key={row.key}
                    row={row}
                    first={first}
                    isPhone={isPhone}
                    indent
                  />
                ))}
              </div>
            ),
          )
        : rows.map((row) => (
            <Row key={row.key} row={row} first={first} isPhone={isPhone} />
          ))}
      {list.hasMore && (
        <div className="px-4 py-3">
          <Button
            variant="outline"
            size="sm"
            loading={list.loadingMore}
            onClick={list.loadMore}
            className={cn(isPhone && "min-h-[44px]")}
          >
            <Trans>Show more</Trans>
          </Button>
        </div>
      )}
    </div>
  );
}

function Empty({ kind }: { kind: Kind }) {
  if (kind === "emails") return <Trans>No emails with this person.</Trans>;
  if (kind === "files")
    return (
      <Trans>
        No files yet. Files here are attachments they sent you and files they
        own in your drives.
      </Trans>
    );
  return <Trans>Nothing with this person yet.</Trans>;
}

function Row({
  row,
  first,
  isPhone,
  indent,
}: {
  row: ActivityRow;
  first: string;
  isPhone: boolean;
  indent?: boolean;
}) {
  const { t } = useLingui();
  const Icon =
    row.kind === "file"
      ? FileIcon
      : row.kind === "chat"
        ? MessageSquareIcon
        : row.kind === "event"
          ? CalendarIcon
          : MailIcon;
  const fallback =
    row.kind === "file"
      ? t`A file`
      : row.kind === "chat"
        ? t`A conversation`
        : row.kind === "event"
          ? t`A meeting`
          : t`An email`;
  const way =
    row.direction === "from"
      ? t`From ${first}`
      : row.direction === "to"
        ? t`To ${first}`
        : row.direction === "with"
          ? t`With ${first}`
          : null;
  const when = formatWhen(row.date);
  const comingMeeting =
    row.kind === "event" && row.date && Date.parse(row.date) > Date.now();
  const line = [
    way,
    row.inProject?.name,
    comingMeeting ? t`Meeting ${when}` : when,
  ]
    .filter(Boolean)
    .join(" · ");
  const className = cn(
    "flex items-start gap-3 border-b border-border px-4 py-2.5",
    indent && "pl-8",
    isPhone && "min-h-[44px]",
  );
  const body = (
    <>
      <Icon
        aria-hidden
        className="mt-0.5 size-4 shrink-0 text-muted-foreground"
      />
      <span className="min-w-0 flex-1">
        <span className="block truncate text-sm font-medium">
          {row.title || fallback}
        </span>
        <span className="block truncate text-xs text-muted-foreground">
          {line}
        </span>
      </span>
    </>
  );
  if (row.open.type === "internal")
    return (
      <Link href={row.open.href} className={cn(className, "hover:bg-accent")}>
        {body}
      </Link>
    );
  if (row.open.type === "external" && isWebAddress(row.open.href))
    return (
      <a
        href={row.open.href}
        target="_blank"
        rel="noopener noreferrer"
        className={cn(className, "hover:bg-accent")}
      >
        {body}
      </a>
    );
  return <div className={className}>{body}</div>;
}

function byConversation(rows: ActivityRow[]) {
  const groups = new Map<string, ActivityRow[]>();
  for (const row of rows) {
    const key = row.conversation ?? row.key;
    groups.set(key, [...(groups.get(key) ?? []), row]);
  }
  return [...groups.values()];
}

function isWebAddress(href: string) {
  try {
    return ["http:", "https:"].includes(new URL(href).protocol);
  } catch {
    return false;
  }
}

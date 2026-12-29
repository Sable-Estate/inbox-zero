"use client";

import { touchTarget } from "@/components/email-list/touch-target";
import { useState } from "react";
import { useLingui } from "@lingui/react/macro";
import { msg } from "@lingui/core/macro";
import { CheckIcon, ChevronDownIcon } from "lucide-react";
import { useRouter, useSearchParams } from "next/navigation";
import useSWR, { useSWRConfig } from "swr";
import {
  MAIL_FOLDERS,
  getFolderUrl,
} from "@/app/(app)/[emailAccountId]/mail/mail-picker-urls";
import {
  getFolderPickerEntries,
  type FolderPickerEntry,
} from "@/app/(app)/[emailAccountId]/mail/folder-picker-entries";
import { loadScheduledForMailboxes } from "@/app/(app)/[emailAccountId]/mail/scheduled-for-mailboxes";
import { usePickerCounts } from "@/app/(app)/[emailAccountId]/mail/use-picker-counts";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Input } from "@/components/ui/input";
import { useFolders } from "@/hooks/useFolders";
import { useLabelCounts } from "@/hooks/useLabelCounts";
import { useLabels } from "@/hooks/useLabels";
import { useAccount } from "@/providers/EmailAccountProvider";
import {
  isGoogleProvider,
  isMicrosoftProvider,
} from "@/utils/email/provider-types";
import { threadsQueryToPredicate } from "@/utils/mail-engine/threads-query";
import { prefixPath } from "@/utils/path";

const FILTER_FROM = 12;
const UNREAD = threadsQueryToPredicate({ type: "unread" });
const DRAFTS = threadsQueryToPredicate({ type: "draft" });

const FOLDER_LABELS = {
  inbox: msg`Inbox`,
  draft: msg`Drafts`,
  scheduled: msg`Scheduled`,
  sent: msg`Sent`,
  snoozed: msg`Snoozed`,
  archive: msg`Archive`,
  spam: msg`Spam`,
  trash: msg`Trash`,
  starred: msg`Starred`,
} as const;

/**
 * Above the list: the name of the open folder, category, folder or label opens
 * everything the side menu has. For all mailboxes only the folders show, with
 * the counts of all of them together.
 */
export function FolderPicker({
  allAccountIds,
}: {
  /** Set when the list joins several mailboxes. */
  allAccountIds?: string[];
}) {
  const { i18n, t } = useLingui();
  const router = useRouter();
  const params = useSearchParams();
  const search = params.toString();
  const { emailAccountId, provider } = useAccount();
  const { fetcher } = useSWRConfig();
  const [open, setOpen] = useState(false);
  const [filter, setFilter] = useState("");
  const isAll = Boolean(allAccountIds);
  const { userLabels } = useLabels();
  const { folders } = useFolders(provider);
  const { countsById } = useLabelCounts({
    emailAccountId,
    labels: isAll ? [] : userLabels,
    folders: isAll ? [] : folders,
  });
  const joinedCounts = usePickerCounts({
    enabled: open && isAll,
    requests: (allAccountIds ?? []).length
      ? [
          { id: "unread", accountIds: allAccountIds ?? [], predicate: UNREAD },
          { id: "draft", accountIds: allAccountIds ?? [], predicate: DRAFTS },
        ]
      : [],
  });
  const scheduledIds = allAccountIds ?? [emailAccountId];
  const { data: scheduled } = useSWR(
    open && fetcher ? ["scheduled-for-mailboxes", ...scheduledIds] : null,
    () => loadScheduledForMailboxes(scheduledIds, fetcher as never),
  );

  const entries = isAll
    ? []
    : getFolderPickerEntries({
        isGoogle: isGoogleProvider(provider),
        isOutlook: isMicrosoftProvider(provider),
        labels: userLabels,
        folders,
        countsById,
        i18n,
      });
  const counts: Partial<Record<string, number>> = {
    inbox: isAll
      ? joinedCounts.get("unread")?.total
      : countsById.get("INBOX")?.unread,
    draft: isAll
      ? joinedCounts.get("draft")?.total
      : countsById.get("DRAFT")?.total,
    scheduled: scheduled?.failedAccountIds.length
      ? undefined
      : scheduled?.rows.length,
  };

  const labelId = params.get("labelId");
  const folderId = params.get("folderId");
  const type = params.get("type") ?? "inbox";
  const activeEntry = entries.find((entry) =>
    entry.kind === "label"
      ? entry.id === labelId
      : entry.kind === "folder"
        ? entry.id === folderId
        : !labelId && !folderId && entry.id === type,
  );
  const currentFolder = activeEntry
    ? null
    : MAIL_FOLDERS.find(
        (folder) => !labelId && !folderId && folder.type === type,
      );
  const needle = filter.trim().toLowerCase();
  const shownEntries = needle
    ? entries.filter((entry) => entry.name.toLowerCase().includes(needle))
    : entries;

  return (
    <DropdownMenu
      onOpenChange={(next) => {
        setOpen(next);
        if (!next) setFilter("");
      }}
      open={open}
    >
      <DropdownMenuTrigger asChild>
        <Button
          className={`gap-1.5 ${touchTarget}`}
          size="xs-2"
          variant="ghost"
        >
          {activeEntry?.name ??
            (currentFolder
              ? i18n._(FOLDER_LABELS[currentFolder.type])
              : i18n._(msg`Folders`))}
          <ChevronDownIcon aria-hidden className="size-3" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent
        align="start"
        className="max-h-[min(28rem,var(--radix-dropdown-menu-content-available-height))] min-w-52 overflow-y-auto"
      >
        {MAIL_FOLDERS.map((folder) => (
          <div key={folder.type}>
            {folder.type === "starred" ? <DropdownMenuSeparator /> : null}
            <DropdownMenuItem
              onSelect={() =>
                router.push(getFolderUrl(emailAccountId, search, folder.type))
              }
            >
              <span className="flex-1">
                {i18n._(FOLDER_LABELS[folder.type])}
              </span>
              <Count value={counts[folder.type]} />
              {currentFolder?.type === folder.type ? (
                <CheckIcon className="size-3.5" />
              ) : null}
            </DropdownMenuItem>
          </div>
        ))}
        {entries.length ? <DropdownMenuSeparator /> : null}
        {entries.length > FILTER_FROM ? (
          <Input
            aria-label={t`Filter`}
            className="mx-1 mb-1 h-7 w-[calc(100%-0.5rem)] text-xs"
            onChange={(event) => setFilter(event.target.value)}
            onKeyDown={(event) => {
              // Typing must reach the field, not the menu's type-to-select.
              if (
                !["ArrowDown", "ArrowUp", "Escape", "Tab"].includes(event.key)
              )
                event.stopPropagation();
            }}
            placeholder={t`Filter`}
            value={filter}
          />
        ) : null}
        {shownEntries.map((entry) => (
          <EntryItem
            active={activeEntry === entry}
            count={
              entry.countId ? countsById.get(entry.countId)?.unread : undefined
            }
            entry={entry}
            key={`${entry.kind}:${entry.id}`}
            onSelect={() => router.push(prefixPath(emailAccountId, entry.path))}
          />
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

function EntryItem({
  entry,
  active,
  count,
  onSelect,
}: {
  entry: FolderPickerEntry;
  active: boolean;
  count: number | undefined;
  onSelect: () => void;
}) {
  return (
    <DropdownMenuItem onSelect={onSelect}>
      <span
        className="flex-1 truncate"
        style={{ paddingLeft: entry.depth * 12 }}
      >
        {entry.name}
      </span>
      <Count value={count} />
      {active ? <CheckIcon className="size-3.5" /> : null}
    </DropdownMenuItem>
  );
}

/** A number that isn't known, or is zero, shows nothing. */
function Count({ value }: { value: number | undefined }) {
  if (!value) return null;
  return (
    <span className="text-muted-foreground text-xs tabular-nums">{value}</span>
  );
}

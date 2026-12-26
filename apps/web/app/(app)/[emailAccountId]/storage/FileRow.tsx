"use client";

import { Trans } from "@lingui/react/macro";
import {
  FileIcon,
  FileImageIcon,
  FileSpreadsheetIcon,
  FileTextIcon,
  PresentationIcon,
} from "lucide-react";
import { tagChipElements } from "@/components/tags/TagChips";
import {
  settlePlaceValue,
  useTagMenu,
  withNames,
} from "@/components/tags/use-tags";
import { cn } from "@/utils";
import { formatWhen, type StorageFileItem } from "./file-list";
import { sourceWithSpace } from "@/utils/storage-ledger/space-label";

export function FileRow({
  file,
  selected,
  focused,
  onOpen,
  onFocus,
  rowRef,
}: {
  file: StorageFileItem;
  selected: boolean;
  focused: boolean;
  onOpen: () => void;
  onFocus?: () => void;
  rowRef?: (el: HTMLButtonElement | null) => void;
}) {
  const Icon = iconFor(file.mimeType);
  const menu = useTagMenu();
  const tags = withNames(settleFileTags(file), menu.tags);
  const subtitle = file.sourceMessageId ? (
    file.sourceSenderName ? (
      <Trans>From {file.sourceSenderName}</Trans>
    ) : (
      <Trans>From email</Trans>
    )
  ) : (
    (file.folder ?? "")
  );

  return (
    <button
      ref={rowRef}
      type="button"
      onClick={onOpen}
      onFocus={onFocus}
      data-file-id={file.id}
      data-focused={focused ? "true" : undefined}
      aria-current={selected ? "true" : undefined}
      className={cn(
        "block w-full border-b border-border px-3 py-2.5 text-left hover:bg-accent focus:bg-accent focus:outline-none",
        (selected || focused) && "bg-accent",
      )}
    >
      <span className="flex items-center gap-2">
        <Icon aria-hidden className="size-4 shrink-0 text-muted-foreground" />
        <span className="min-w-0 flex-1 truncate text-sm font-medium">
          {file.name}
        </span>
        <span className="shrink-0 text-xs text-muted-foreground">
          {formatWhen(file.modifiedAt)}
        </span>
      </span>
      <span className="mt-0.5 flex items-center gap-2 pl-6">
        <span className="min-w-0 flex-1 truncate text-xs text-muted-foreground">
          {subtitle}
        </span>
        <span className="shrink-0 text-xs text-muted-foreground">
          {sourceWithSpace(file)}
        </span>
      </span>
      {tags.length ? (
        // Inert here: a row is one button, so a chip is changed in the open file.
        <span className="mt-1 flex min-w-0 items-center gap-1 pl-6 max-sm:max-w-full max-sm:overflow-hidden">
          {tagChipElements(tags)}
        </span>
      ) : null}
    </button>
  );
}

function iconFor(mimeType: string | null) {
  const mime = (mimeType ?? "").toLowerCase();
  if (mime.includes("pdf")) return FileTextIcon;
  if (mime.startsWith("image/")) return FileImageIcon;
  if (
    mime.includes("spreadsheet") ||
    mime.includes("excel") ||
    mime.includes("csv")
  )
    return FileSpreadsheetIcon;
  if (mime.includes("presentation") || mime.includes("powerpoint"))
    return PresentationIcon;
  if (
    mime.includes("wordprocessing") ||
    mime.includes("msword") ||
    mime.includes("document") ||
    mime.startsWith("text/")
  )
    return FileTextIcon;
  return FileIcon;
}

function settleFileTags(file: StorageFileItem) {
  if (!file.tags) return [];
  return settlePlaceValue(
    `file:${file.id}`,
    {
      tags: file.tags,
      available: file.tagsAvailable ?? false,
      stale: file.tagsStale,
      waiting: file.tagsWaiting,
    },
    { remember: false },
  ).tags;
}

"use client";

import Link from "next/link";
import { useState } from "react";
import useSWR from "swr";
import { Trans, useLingui } from "@lingui/react/macro";
import {
  ChevronLeftIcon,
  CopyIcon,
  ExternalLinkIcon,
  FolderOpenIcon,
  MoreHorizontalIcon,
  TagsIcon,
} from "lucide-react";
import { AddToProjectMenuItem } from "@/components/AddToProject";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { toastSuccess } from "@/components/Toast";
import { PlaceSuggestions } from "@/components/tags/PlaceSuggestions";
import { tagChipElements } from "@/components/tags/TagChips";
import { acceptOrRefuse } from "@/components/tags/tag-actions";
import { TagPicker } from "@/components/tags/TagPicker";
import { useTagContext } from "@/components/tags/use-tag-text";
import {
  settlePlaceValue,
  useTagMenu,
  withNames,
} from "@/components/tags/use-tags";
import { prefixPath } from "@/utils/path";
import type { GetStorageSourceMessageResponse } from "@/app/api/user/storage/source-message/route";
import type { EngineSource } from "@/utils/engine/types";
import { formatFileSize, formatWhen, type StorageFileItem } from "./file-list";
import { sourceWithSpace } from "@/utils/storage-ledger/space-label";

const ENGINE_SOURCE_OF_FILE: Record<string, EngineSource> = {
  raven_drive: "raven_drive",
  google: "google_drive",
  microsoft: "onedrive",
};

export function FileDetail({
  file,
  isPhone,
  onBack,
  onShowFolder,
}: {
  file: StorageFileItem;
  isPhone: boolean;
  onBack: () => void;
  onShowFolder: (folder: string, spaceId: string | null) => void;
}) {
  const { t } = useLingui();
  const tagMenu = useTagMenu();
  const tagCtx = useTagContext();
  const [tagsOpen, setTagsOpen] = useState(false);
  const place = { kind: "file" as const, fileId: file.id };
  // Offered where an item can come: the engine is on and the file has a feed.
  const canTag = tagMenu.enabled && file.tagsAvailable;
  const tags = withNames(
    file.tags
      ? settlePlaceValue(
          `file:${file.id}`,
          {
            tags: file.tags,
            available: file.tagsAvailable ?? false,
            stale: file.tagsStale,
            waiting: file.tagsWaiting,
          },
          { remember: false },
        ).tags
      : [],
    tagMenu.tags,
  );
  const folder = file.folder;

  const copyLink = async () => {
    if (!file.link) return;
    await navigator.clipboard.writeText(file.link);
    toastSuccess({ description: t`Link copied` });
  };

  const meta = [
    sourceWithSpace(file),
    folder,
    formatFileSize(file.sizeBytes),
    file.modifiedAt ? formatWhen(file.modifiedAt) : null,
    file.owner,
  ].filter(Boolean);

  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col">
      <div className="flex items-center gap-2 border-b border-border px-4 py-3">
        {isPhone && (
          <Button
            variant="ghost"
            size="icon"
            onClick={onBack}
            aria-label={t`Back`}
            className="min-h-[44px] min-w-[44px]"
          >
            <ChevronLeftIcon className="size-5" />
          </Button>
        )}
        <h2 className="min-w-0 flex-1 truncate text-lg font-semibold">
          {file.name}
        </h2>
        {canTag ? (
          <Button
            variant="ghost"
            aria-label={t`Tags`}
            className="min-h-[44px]"
            onClick={() => setTagsOpen(true)}
          >
            <TagsIcon className="size-4 sm:mr-2" />
            <span className="max-sm:sr-only">
              <Trans>Tags</Trans>
            </span>
          </Button>
        ) : null}
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button
              variant="ghost"
              size="icon"
              aria-label={t`More actions`}
              className="min-h-[44px] min-w-[44px]"
            >
              <MoreHorizontalIcon className="size-5" />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end">
            {file.link && (
              <DropdownMenuItem onSelect={() => copyLink()}>
                <CopyIcon className="size-4" />
                <Trans>Copy link</Trans>
              </DropdownMenuItem>
            )}
            <AddToProjectMenuItem
              target={{ kind: "file", storageFileId: file.id }}
              source={ENGINE_SOURCE_OF_FILE[file.source] ?? "dropbox"}
              canAdd={file.source in ENGINE_SOURCE_OF_FILE}
            />
            {folder && (
              <DropdownMenuItem
                onSelect={() => onShowFolder(folder, file.spaceId)}
              >
                <FolderOpenIcon className="size-4" />
                <Trans>Show the folder&apos;s files</Trans>
              </DropdownMenuItem>
            )}
          </DropdownMenuContent>
        </DropdownMenu>
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto px-4 py-4">
        <p className="text-sm text-muted-foreground">{meta.join(" · ")}</p>
        {tags.length ? (
          <div className="mt-2 flex flex-wrap items-center gap-1">
            {tags.map((tag) => (
              <span key={`${tag.kind}-${tag.name}`}>
                {
                  tagChipElements([tag], {
                    onAccept: async () => {
                      await acceptOrRefuse({
                        ctx: tagCtx,
                        place,
                        tag,
                        state: "on",
                      });
                    },
                    onRemove: async () => {
                      await acceptOrRefuse({
                        ctx: tagCtx,
                        place,
                        tag,
                        state: "off",
                      });
                    },
                  })[0]
                }
              </span>
            ))}
          </div>
        ) : null}
        {canTag ? (
          <div className="mt-2">
            <PlaceSuggestions enabled place={place} />
          </div>
        ) : null}

        <div className="mt-4">
          {file.source === "raven_drive" ? (
            <Button asChild className="min-h-[44px]">
              <Link
                href={`/${file.emailAccountId}/storage/raven-drive?file=${encodeURIComponent(file.fileId)}`}
              >
                <ExternalLinkIcon className="mr-2 size-4" />
                <Trans>Open</Trans>
              </Link>
            </Button>
          ) : file.openUrl ? (
            <Button asChild className="min-h-[44px]">
              <a href={file.openUrl} target="_blank" rel="noreferrer">
                <ExternalLinkIcon className="mr-2 size-4" />
                <Trans>Open</Trans>
              </a>
            </Button>
          ) : (
            <p className="text-sm text-muted-foreground">
              <Trans>This file has no link to open.</Trans>
            </p>
          )}
        </div>

        {tagsOpen ? (
          <TagPicker onClose={() => setTagsOpen(false)} places={[place]} />
        ) : null}

        {file.sourceMessageId && (
          <CameWith
            messageId={file.sourceMessageId}
            emailAccountId={file.emailAccountId}
          />
        )}
      </div>
    </div>
  );
}

function CameWith({
  messageId,
  emailAccountId,
}: {
  messageId: string;
  emailAccountId: string;
}) {
  const { data } = useSWR<GetStorageSourceMessageResponse>(
    `/api/user/storage/source-message?messageId=${encodeURIComponent(
      messageId,
    )}&emailAccountId=${encodeURIComponent(emailAccountId)}`,
  );
  const message = data?.message;
  if (!message) return null;

  const href = prefixPath(
    message.emailAccountId,
    `/mail?thread-id=${encodeURIComponent(message.threadId)}`,
  );

  return (
    <div className="mt-6">
      <h3 className="text-sm font-semibold">
        <Trans>Came with</Trans>
      </h3>
      <Link
        href={href}
        className="mt-2 block rounded-md border border-border px-3 py-3 hover:bg-accent"
      >
        <span className="block truncate text-sm font-medium">
          {message.sender}
        </span>
        <span className="mt-0.5 block truncate text-xs text-muted-foreground">
          {formatWhen(message.date)} · {message.mailbox}
        </span>
      </Link>
    </div>
  );
}

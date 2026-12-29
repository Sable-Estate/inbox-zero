"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import useSWRInfinite from "swr/infinite";
import useSWR from "swr";
import Link from "next/link";
import { useAction } from "next-safe-action/hooks";
import { parseAsString, useQueryStates } from "nuqs";
import { Trans, useLingui } from "@lingui/react/macro";
import {
  CheckIcon,
  ChevronDownIcon,
  DownloadIcon,
  MoreHorizontalIcon,
  RefreshCwIcon,
  SearchIcon,
  XIcon,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Tooltip } from "@/components/Tooltip";
import { LoadingContent } from "@/components/LoadingContent";
import { toastError, toastSuccess } from "@/components/Toast";
import { useAccount } from "@/providers/EmailAccountProvider";
import { syncStorageAction } from "@/utils/actions/storage";
import { getActionErrorMessage } from "@/utils/error";
import type { GetStorageFilesResponse } from "@/app/api/user/storage/files/route";
import type { GetRavenDriveSpacesResponse } from "@/app/api/user/raven-drive/spaces/route";
import { ConnectStorage } from "./ConnectStorage";
import { FileRow } from "./FileRow";
import { FileDetail } from "./FileDetail";
import {
  appendUniqueFiles,
  STORAGE_SOURCE_LABELS,
  type StorageFileItem,
} from "./file-list";
import { tagFilterStatus } from "@/components/tags/tag-model";
import { TagFilterChip } from "@/components/tags/TagFilterChip";
import { TAGS_CHANGED_EVENT, useTagMenu } from "@/components/tags/use-tags";
import { useIsPhone } from "./use-is-phone";

const PAGE_SIZE = 50;

export function FilesScreen() {
  const { t } = useLingui();
  const { emailAccountId } = useAccount();
  const isPhone = useIsPhone();
  const { data: ravenDriveSpaces } = useSWR<GetRavenDriveSpacesResponse>(
    "/api/user/raven-drive/spaces",
  );

  const [params, setParams] = useQueryStates({
    drive: parseAsString.withDefault("all"),
    type: parseAsString.withDefault(""),
    q: parseAsString.withDefault(""),
    folder: parseAsString.withDefault(""),
    tag: parseAsString.withDefault(""),
    space: parseAsString.withDefault(""),
    file: parseAsString.withDefault(""),
  });
  const drive = params.drive;
  const type = params.type;
  const query = params.q;
  const folder = params.folder;
  const tagMenu = useTagMenu();
  // Engine off or a tag that is gone: no filter. A menu that does not answer:
  // no list, never an unfiltered one.
  const { activeTag, status: tagStatus } = tagFilterStatus({
    tagParam: params.tag || null,
    menu: { ...tagMenu, failed: Boolean(tagMenu.error) },
    ids: { loaded: true, failed: false },
  });
  const tag = tagStatus === "ready" ? (activeTag ?? "") : "";
  const tagWaiting = tagStatus === "loading" || tagStatus === "failed";
  // "own" pins the person's own files; an id pins that team space / Shared Drive.
  const space = params.space;

  const [modifiedFrom, setModifiedFrom] = useState("");
  const [modifiedTo, setModifiedTo] = useState("");
  const [senderEmail, setSenderEmail] = useState("");
  const [connectOpen, setConnectOpen] = useState(false);
  const [failedSources, setFailedSources] = useState<string[]>([]);
  const [focusedIndex, setFocusedIndex] = useState(0);

  const filterKey = JSON.stringify([
    drive,
    type,
    query,
    folder,
    tag,
    space,
    modifiedFrom,
    modifiedTo,
    senderEmail,
  ]);

  const getKey = (
    pageIndex: number,
    previousPageData: GetStorageFilesResponse | null,
  ) => {
    if (tagWaiting) return null;
    if (previousPageData && !previousPageData.nextCursor) return null;
    const search = new URLSearchParams({
      scope: "all",
      limit: String(PAGE_SIZE),
    });
    if (drive !== "all") search.set("source", drive);
    if (type) search.set("type", type);
    if (query.trim()) search.set("query", query.trim());
    if (folder) search.set("folder", folder);
    if (tag) search.set("tag", tag);
    if (space) search.set("space", space === "own" ? "" : space);
    if (modifiedFrom) search.set("modifiedFrom", modifiedFrom);
    if (modifiedTo) search.set("modifiedTo", modifiedTo);
    if (senderEmail.trim()) search.set("senderEmail", senderEmail.trim());
    if (pageIndex > 0 && previousPageData?.nextCursor)
      search.set("cursor", previousPageData.nextCursor);
    return `/api/user/storage/files?${search.toString()}`;
  };

  const { data, error, setSize, isValidating, mutate } =
    useSWRInfinite<GetStorageFilesResponse>(getKey, {
      revalidateFirstPage: false,
      revalidateOnFocus: false,
    });

  // The rows hold their tags: a change made anywhere reads them again.
  useEffect(() => {
    const onTagsChanged = () => {
      mutate();
    };
    window.addEventListener(TAGS_CHANGED_EVENT, onTagsChanged);
    return () => window.removeEventListener(TAGS_CHANGED_EVENT, onTagsChanged);
  }, [mutate]);

  const pages = useMemo(() => data ?? [], [data]);
  const files = useMemo(
    () =>
      pages.reduce(
        (acc, page) => appendUniqueFiles(acc, page.files),
        [] as StorageFileItem[],
      ),
    [pages],
  );
  const sources = pages[0]?.sources ?? [];
  const hasMore = Boolean(pages[pages.length - 1]?.nextCursor);
  const isLoading = !data && !error;
  const openFile = files.find((file) => file.id === params.file) ?? null;
  const noDrives = sources.length === 0;
  const driveFiltered = drive !== "all" && !sources.includes(drive);

  // A new filter starts a fresh list rather than paging the old one.
  const previousFilterKey = useRef(filterKey);
  useEffect(() => {
    if (previousFilterKey.current !== filterKey) {
      previousFilterKey.current = filterKey;
      setSize(1);
      setFocusedIndex(0);
    }
  }, [filterKey, setSize]);

  const listRef = useRef<HTMLDivElement>(null);
  const sentinelRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const sentinel = sentinelRef.current;
    const root = listRef.current;
    if (!sentinel || !root || typeof IntersectionObserver === "undefined")
      return;
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries[0].isIntersecting && hasMore && !isValidating)
          setSize((current) => current + 1);
      },
      { root, rootMargin: "200px" },
    );
    observer.observe(sentinel);
    return () => observer.disconnect();
  }, [hasMore, isValidating, setSize]);

  const rowRefs = useRef<(HTMLButtonElement | null)[]>([]);
  useEffect(() => {
    rowRefs.current[focusedIndex]?.focus();
  }, [focusedIndex]);

  const open = (file: StorageFileItem) =>
    setParams({ file: file.id }, { history: "push" });
  const close = () => setParams({ file: null }, { history: "replace" });

  const onListKeyDown = (event: React.KeyboardEvent) => {
    if (event.key === "ArrowDown") {
      event.preventDefault();
      setFocusedIndex((index) => Math.min(index + 1, files.length - 1));
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      setFocusedIndex((index) => Math.max(index - 1, 0));
    } else if (event.key === "Enter") {
      event.preventDefault();
      const file = files[focusedIndex];
      if (file) open(file);
    } else if (event.key === "Escape") {
      close();
    }
  };

  const { execute: sync, isExecuting } = useAction(
    syncStorageAction.bind(null, emailAccountId),
    {
      onSuccess: ({ data: result }) => {
        const failed = [
          ...new Set(
            (result?.outcomes ?? [])
              .filter((entry) => entry.outcome.status === "error")
              .map((entry) => entry.source),
          ),
        ];
        setFailedSources(failed);
        if (!failed.length) toastSuccess({ description: t`Files updated` });
        mutate();
      },
      onError: ({ error: actionError }) =>
        toastError({
          title: t`Could not look for new files`,
          description: getActionErrorMessage(actionError),
        }),
    },
  );

  const exportSearch = new URLSearchParams({ scope: "all" });
  if (drive !== "all") exportSearch.set("source", drive);
  if (type) exportSearch.set("type", type);
  if (query.trim()) exportSearch.set("query", query.trim());
  if (folder) exportSearch.set("folder", folder);
  if (tag) exportSearch.set("tag", tag);
  if (space) exportSearch.set("space", space === "own" ? "" : space);
  if (modifiedFrom) exportSearch.set("modifiedFrom", modifiedFrom);
  if (modifiedTo) exportSearch.set("modifiedTo", modifiedTo);
  if (senderEmail.trim()) exportSearch.set("senderEmail", senderEmail.trim());

  const showList = !isPhone || !openFile;
  const showDetail = Boolean(openFile) || !isPhone;

  return (
    <div className="flex h-[calc(100svh-5rem)] max-[820px]:h-[calc(100svh-12rem)] flex-col">
      <div className="flex items-center justify-between gap-2 px-4 py-3">
        <h1 className="text-xl font-semibold">
          <Trans>Files</Trans>
        </h1>
        <div className="flex items-center gap-1">
          <Tooltip content={t`Look for new files`}>
            <Button
              variant="ghost"
              size="icon"
              onClick={() => sync({})}
              loading={isExecuting}
              aria-label={t`Look for new files`}
              className="min-h-[44px] min-w-[44px]"
            >
              <RefreshCwIcon className="size-4" />
            </Button>
          </Tooltip>
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button
                variant="ghost"
                size="icon"
                aria-label={t`List options`}
                className="min-h-[44px] min-w-[44px]"
              >
                <MoreHorizontalIcon className="size-4" />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="w-72">
              <DropdownMenuItem asChild disabled={tagWaiting}>
                <a
                  aria-disabled={tagWaiting || undefined}
                  href={
                    tagWaiting
                      ? undefined
                      : `/api/user/storage/export?${exportSearch.toString()}`
                  }
                  download="storage-files.csv"
                >
                  <DownloadIcon className="size-4" />
                  <Trans>Export CSV</Trans>
                </a>
              </DropdownMenuItem>
              {!noDrives && (
                <DropdownMenuItem onSelect={() => setConnectOpen(true)}>
                  <Trans>Connect another drive</Trans>
                </DropdownMenuItem>
              )}
              <DropdownMenuSeparator />
              <div className="space-y-2 px-2 py-1.5">
                <label
                  htmlFor="files-modified-from"
                  className="block text-xs text-muted-foreground"
                >
                  <Trans>Modified from</Trans>
                </label>
                <Input
                  id="files-modified-from"
                  type="date"
                  className="h-9"
                  value={modifiedFrom}
                  onChange={(e) => setModifiedFrom(e.target.value)}
                />
                <label
                  htmlFor="files-modified-to"
                  className="block text-xs text-muted-foreground"
                >
                  <Trans>Modified to</Trans>
                </label>
                <Input
                  id="files-modified-to"
                  type="date"
                  className="h-9"
                  value={modifiedTo}
                  onChange={(e) => setModifiedTo(e.target.value)}
                />
                <label
                  htmlFor="files-sender"
                  className="block text-xs text-muted-foreground"
                >
                  <Trans>From sender</Trans>
                </label>
                <Input
                  id="files-sender"
                  className="h-9"
                  placeholder={t`Sender email`}
                  value={senderEmail}
                  onChange={(e) => setSenderEmail(e.target.value)}
                />
              </div>
            </DropdownMenuContent>
          </DropdownMenu>
        </div>
      </div>

      {failedSources.length > 0 && (
        <div
          role="status"
          className="flex items-center gap-2 border-y border-border bg-muted/40 px-4 py-2 text-sm"
        >
          <span className="min-w-0 flex-1 truncate">
            <Trans>
              {failedSources
                .map((source) => STORAGE_SOURCE_LABELS[source] ?? source)
                .join(", ")}{" "}
              couldn&apos;t be updated.
            </Trans>
          </span>
          <Button variant="outline" size="sm" onClick={() => sync({})}>
            <Trans>Try again</Trans>
          </Button>
        </div>
      )}

      {connectOpen && !noDrives && (
        <div className="border-b border-border px-4 py-2">
          <ConnectStorage onChanged={() => mutate()} />
        </div>
      )}

      <div className="flex min-h-0 flex-1">
        {showList && (
          <div className="flex min-h-0 w-full flex-col border-border md:w-[clamp(258px,32vw,400px)] md:shrink-0 md:border-r">
            <div className="flex items-center gap-2 px-3 pt-2">
              <DrivePicker
                drive={drive}
                sources={sources}
                onChange={(value) => setParams({ drive: value, file: null })}
                hasRavenDrive={Boolean(
                  ravenDriveSpaces?.spaces?.length ||
                    ravenDriveSpaces?.availability === "setting_up" ||
                    ravenDriveSpaces?.availability === "not_linked",
                )}
                ravenDriveHref={`/${emailAccountId}/storage/raven-drive`}
              />
              <TypePicker
                type={type}
                onChange={(value) => setParams({ type: value, file: null })}
              />
              <TagFilterChip
                onChange={(value) => setParams({ tag: value, file: null })}
                value={tag || null}
              />
            </div>
            <div className="relative px-3 py-2">
              <SearchIcon className="absolute left-5 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" />
              <Input
                className="h-10 pl-8"
                placeholder={t`Find a file`}
                value={query}
                onChange={(e) => setParams({ q: e.target.value, file: null })}
              />
            </div>
            {folder && (
              <div className="flex items-center gap-2 px-3 pb-2 text-xs text-muted-foreground">
                <span className="min-w-0 flex-1 truncate">
                  <Trans>Folder: {folder}</Trans>
                </span>
                <button
                  type="button"
                  aria-label={t`Clear folder filter`}
                  onClick={() => setParams({ folder: null, space: null })}
                >
                  <XIcon className="size-3.5" />
                </button>
              </div>
            )}

            <div
              ref={listRef}
              onKeyDown={onListKeyDown}
              className="min-h-0 flex-1 overflow-y-auto"
              data-testid="files-list"
            >
              {tagStatus === "failed" || (tag && error) ? (
                <div className="px-4 py-8 text-sm" role="alert">
                  <p>
                    <Trans>Couldn&apos;t filter by tag. Try again.</Trans>
                  </p>
                  <Button
                    className="mt-3 min-h-11"
                    onClick={() => {
                      tagMenu.refresh();
                      mutate();
                    }}
                    size="sm"
                    variant="outline"
                  >
                    <Trans>Try again</Trans>
                  </Button>
                  <Button
                    className="mt-3 ml-2 min-h-11"
                    onClick={() => setParams({ tag: null, file: null })}
                    size="sm"
                    variant="outline"
                  >
                    <Trans>Clear filters</Trans>
                  </Button>
                </div>
              ) : (
                <LoadingContent error={error} loading={isLoading}>
                  {files.map((file, index) => (
                    <FileRow
                      key={file.id}
                      file={file}
                      selected={openFile?.id === file.id}
                      focused={index === focusedIndex}
                      onOpen={() => open(file)}
                      onFocus={() => setFocusedIndex(index)}
                      rowRef={(el) => {
                        rowRefs.current[index] = el;
                      }}
                    />
                  ))}
                  {files.length === 0 && (
                    <div className="px-4 py-8 text-sm text-muted-foreground">
                      {driveFiltered && !tag ? (
                        <p>
                          {query.trim() || type || folder ? (
                            <Trans>No files match.</Trans>
                          ) : (
                            <Trans>No files here yet.</Trans>
                          )}
                        </p>
                      ) : noDrives && !driveFiltered ? (
                        <>
                          <p>
                            <Trans>
                              No files yet. Connect a drive, then look for new
                              files.
                            </Trans>
                          </p>
                          <ConnectStorage onChanged={() => mutate()} />
                        </>
                      ) : tag ? (
                        <>
                          <p>
                            <Trans>Nothing matches</Trans>
                          </p>
                          <Button
                            className="mt-3 min-h-11"
                            onClick={() =>
                              setParams({
                                drive: null,
                                type: null,
                                q: null,
                                folder: null,
                                tag: null,
                                file: null,
                              })
                            }
                            size="sm"
                            variant="outline"
                          >
                            <Trans>Clear filters</Trans>
                          </Button>
                        </>
                      ) : (
                        <p>
                          <Trans>No files match.</Trans>
                        </p>
                      )}
                    </div>
                  )}
                  <div ref={sentinelRef} />
                </LoadingContent>
              )}
            </div>
          </div>
        )}

        {showDetail &&
          (openFile ? (
            <FileDetail
              file={openFile}
              isPhone={isPhone}
              onBack={close}
              onShowFolder={(value, spaceId) =>
                setParams({
                  folder: value,
                  space: spaceId ?? "own",
                  file: null,
                })
              }
            />
          ) : (
            <div className="hidden flex-1 items-center justify-center text-sm text-muted-foreground md:flex">
              <Trans>Select a file to open it</Trans>
            </div>
          ))}
      </div>
    </div>
  );
}

function DrivePicker({
  drive,
  sources,
  onChange,
  hasRavenDrive,
  ravenDriveHref,
}: {
  drive: string;
  sources: string[];
  onChange: (value: string) => void;
  hasRavenDrive: boolean;
  ravenDriveHref: string;
}) {
  const { t } = useLingui();
  const label =
    drive === "all" ? t`All files` : (STORAGE_SOURCE_LABELS[drive] ?? drive);
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button variant="ghost" size="sm" className="gap-1.5">
          <span className="max-w-32 truncate">{label}</span>
          <ChevronDownIcon aria-hidden className="size-3" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start">
        <DropdownMenuItem onSelect={() => onChange("all")}>
          <span className="flex-1">
            <Trans>All files</Trans>
          </span>
          {drive === "all" && <CheckIcon className="size-3.5" />}
        </DropdownMenuItem>
        {hasRavenDrive && (
          <DropdownMenuItem asChild>
            <Link href={ravenDriveHref}>
              <Trans>Raven Drive</Trans>
            </Link>
          </DropdownMenuItem>
        )}
        {sources
          .filter((source) => source !== "raven_drive")
          .map((source) => (
            <DropdownMenuItem key={source} onSelect={() => onChange(source)}>
              <span className="flex-1">
                {STORAGE_SOURCE_LABELS[source] ?? source}
              </span>
              {drive === source && <CheckIcon className="size-3.5" />}
            </DropdownMenuItem>
          ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

function TypePicker({
  type,
  onChange,
}: {
  type: string;
  onChange: (value: string) => void;
}) {
  const { t } = useLingui();
  const options = [
    { value: "", label: t`All types` },
    { value: "pdf", label: t`PDF` },
    { value: "document", label: t`Document` },
    { value: "spreadsheet", label: t`Spreadsheet` },
    { value: "presentation", label: t`Presentation` },
    { value: "image", label: t`Image` },
    { value: "other", label: t`Other` },
  ];
  const label = options.find((option) => option.value === type)?.label;
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button variant="ghost" size="sm" className="gap-1.5">
          <span className="max-w-28 truncate">{label}</span>
          <ChevronDownIcon aria-hidden className="size-3" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start">
        {options.map((option) => (
          <DropdownMenuItem
            key={option.value}
            onSelect={() => onChange(option.value)}
          >
            <span className="flex-1">{option.label}</span>
            {type === option.value && <CheckIcon className="size-3.5" />}
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

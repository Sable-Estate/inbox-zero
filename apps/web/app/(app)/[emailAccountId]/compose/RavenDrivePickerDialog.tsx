"use client";

import type { I18n, MessageDescriptor } from "@lingui/core";
import { msg } from "@lingui/core/macro";
import { Plural, Trans, useLingui } from "@lingui/react/macro";
import {
  CheckIcon,
  ChevronLeftIcon,
  ChevronRightIcon,
  FileIcon,
  FolderIcon,
  Loader2Icon,
  SearchIcon,
} from "lucide-react";
import {
  type KeyboardEvent,
  useCallback,
  useEffect,
  useMemo,
  useReducer,
  useRef,
  useState,
} from "react";
import type { RavenDriveFileItem } from "@/app/api/user/raven-drive/files/route";
import { ButtonLoader } from "@/components/Loading";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { cn } from "@/utils";
import {
  fetchRavenDriveFolderPage,
  filterAndOrderDriveItems,
  formatDriveFileSize,
  formatDriveUpdatedDate,
  RavenDriveError,
  type RavenDriveFolderCrumb,
  reduceRavenDriveFolderState,
} from "./raven-drive-picker";

const ROOT_CRUMB: RavenDriveFolderCrumb = { id: "root", name: "Raven Drive" };

export function RavenDrivePickerDialog({
  open,
  onOpenChange,
  emailAccountId,
  attachedDriveFileIds,
  isFileAttached,
  onDriveUnavailable,
  onAttach,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  emailAccountId: string;
  attachedDriveFileIds?: ReadonlySet<string>;
  isFileAttached?: (item: RavenDriveFileItem) => boolean;
  onDriveUnavailable?: () => void;
  onAttach: (files: RavenDriveFileItem[]) => void | Promise<void>;
}) {
  const { t, i18n } = useLingui();
  const [folderTrail, setFolderTrail] = useState<RavenDriveFolderCrumb[]>([
    ROOT_CRUMB,
  ]);
  const [filterQuery, setFilterQuery] = useState("");
  const [selected, setSelected] = useState<Map<string, RavenDriveFileItem>>(
    () => new Map(),
  );
  const [folderState, dispatch] = useReducer(reduceRavenDriveFolderState, {
    status: "loading",
    folderId: "root",
  });
  const listRef = useRef<HTMLDivElement>(null);
  const pendingFocusIdsRef = useRef<Set<string> | null>(null);
  const loadAbortRef = useRef<AbortController | null>(null);
  const loadMoreAbortRef = useRef<AbortController | null>(null);
  const onDriveUnavailableRef = useRef(onDriveUnavailable);
  onDriveUnavailableRef.current = onDriveUnavailable;

  const currentFolder = folderTrail[folderTrail.length - 1] ?? ROOT_CRUMB;

  const isAlreadyAttached = (item: RavenDriveFileItem) =>
    Boolean(attachedDriveFileIds?.has(item.id) || isFileAttached?.(item));

  const loadFolder = useCallback(
    (folderId: string) => {
      pendingFocusIdsRef.current = null;
      loadAbortRef.current?.abort();
      loadMoreAbortRef.current?.abort();
      loadMoreAbortRef.current = null;
      const controller = new AbortController();
      loadAbortRef.current = controller;
      dispatch({ type: "load-start", folderId });

      fetchRavenDriveFolderPage({
        emailAccountId,
        folderId,
        signal: controller.signal,
      })
        .then((page) => {
          if (controller.signal.aborted) return;
          dispatch({
            type: "load-success",
            folderId,
            items: page.items,
            nextMarker: page.nextMarker,
          });
        })
        .catch((error: unknown) => {
          if (controller.signal.aborted) return;
          if (
            error instanceof RavenDriveError &&
            error.code === "unavailable"
          ) {
            dispatch({
              type: "load-unavailable",
              folderId,
              reason: error.serverMessage,
            });
            onDriveUnavailableRef.current?.();
            return;
          }
          dispatch({ type: "load-error", folderId });
        });
    },
    [emailAccountId],
  );

  useEffect(() => {
    if (!open) {
      pendingFocusIdsRef.current = null;
      loadAbortRef.current?.abort();
      loadAbortRef.current = null;
      loadMoreAbortRef.current?.abort();
      loadMoreAbortRef.current = null;
      setFolderTrail([ROOT_CRUMB]);
      setFilterQuery("");
      setSelected(new Map());
      return;
    }

    loadFolder(currentFolder.id);
    return () => {
      loadAbortRef.current?.abort();
      loadMoreAbortRef.current?.abort();
    };
  }, [open, currentFolder.id, loadFolder]);

  const visibleItems = useMemo(() => {
    if (folderState.status !== "ready") return [];
    return filterAndOrderDriveItems(folderState.items, filterQuery);
  }, [folderState, filterQuery]);

  useEffect(() => {
    const newIds = pendingFocusIdsRef.current;
    if (!newIds || folderState.status !== "ready") return;
    pendingFocusIdsRef.current = null;
    const container = listRef.current;
    if (!container) return;
    const controls = Array.from(
      container.querySelectorAll<HTMLButtonElement>(
        "[data-drive-item-control]:not(:disabled)",
      ),
    );
    const firstNewControl = controls.find((control) =>
      newIds.has(control.dataset.driveItemId ?? ""),
    );
    if (firstNewControl) {
      firstNewControl.focus();
      return;
    }
    container
      .querySelector<HTMLButtonElement>("[data-drive-load-more]:not(:disabled)")
      ?.focus();
  }, [folderState]);

  const openFolder = (item: RavenDriveFileItem) => {
    pendingFocusIdsRef.current = null;
    setFilterQuery("");
    setFolderTrail((trail) => [...trail, { id: item.id, name: item.name }]);
  };

  const navigateToCrumb = (index: number) => {
    pendingFocusIdsRef.current = null;
    setFilterQuery("");
    setFolderTrail((trail) => trail.slice(0, index + 1));
  };

  const goBack = () => {
    if (folderTrail.length <= 1) return;
    pendingFocusIdsRef.current = null;
    setFilterQuery("");
    setFolderTrail((trail) => trail.slice(0, -1));
  };

  const toggleFile = (item: RavenDriveFileItem) => {
    if (isAlreadyAttached(item)) return;
    setSelected((prev) => {
      const next = new Map(prev);
      if (next.has(item.id)) next.delete(item.id);
      else next.set(item.id, item);
      return next;
    });
  };

  const loadMore = () => {
    if (
      folderState.status !== "ready" ||
      !folderState.nextMarker ||
      folderState.pageState.status === "loading-more"
    ) {
      return;
    }
    const folderId = folderState.folderId;
    const marker = folderState.nextMarker;
    const previousIds = new Set(folderState.items.map((item) => item.id));
    loadMoreAbortRef.current?.abort();
    const controller = new AbortController();
    loadMoreAbortRef.current = controller;
    dispatch({ type: "load-more-start", folderId });

    fetchRavenDriveFolderPage({
      emailAccountId,
      folderId,
      marker,
      signal: controller.signal,
    })
      .then((page) => {
        if (controller.signal.aborted) return;
        pendingFocusIdsRef.current = new Set(
          page.items
            .map((item) => item.id)
            .filter((id) => !previousIds.has(id)),
        );
        dispatch({
          type: "load-more-success",
          folderId,
          items: page.items,
          nextMarker: page.nextMarker,
        });
      })
      .catch((error: unknown) => {
        if (controller.signal.aborted) return;
        pendingFocusIdsRef.current = null;
        if (error instanceof RavenDriveError && error.code === "unavailable") {
          dispatch({
            type: "load-unavailable",
            folderId,
            reason: error.serverMessage,
          });
          onDriveUnavailableRef.current?.();
          return;
        }
        dispatch({ type: "load-more-error", folderId });
      });
  };

  const handleListKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
    const container = listRef.current;
    if (!container) return;
    const controls = Array.from(
      container.querySelectorAll<HTMLButtonElement>(
        "[data-drive-item-control]:not(:disabled)",
      ),
    );
    if (!controls.length) return;
    const activeIndex = controls.indexOf(
      document.activeElement as HTMLButtonElement,
    );
    if (activeIndex === -1) return;
    event.preventDefault();
    const nextIndex =
      event.key === "ArrowDown"
        ? Math.min(activeIndex + 1, controls.length - 1)
        : Math.max(activeIndex - 1, 0);
    controls[nextIndex]?.focus();
  };

  const handleConfirm = () => {
    if (selected.size === 0) return;
    const chosen = Array.from(selected.values());
    onOpenChange(false);
    onAttach(chosen);
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        className="flex max-h-[85dvh] w-[calc(100vw-1.5rem)] max-w-lg flex-col gap-3 overflow-hidden p-4 sm:p-6"
        data-raven-drive-picker
      >
        <DialogHeader className="shrink-0 text-left">
          <DialogTitle>
            <Trans>Attach from Raven Drive</Trans>
          </DialogTitle>
          <DialogDescription className="sr-only">
            <Trans>
              Choose files from your Raven Drive to attach to this email.
            </Trans>
          </DialogDescription>
        </DialogHeader>

        <div className="flex shrink-0 items-center gap-2">
          {folderTrail.length > 1 && (
            <Button
              className="-ml-2 h-8 shrink-0 gap-1 px-2"
              onClick={goBack}
              size="sm"
              type="button"
              variant="ghost"
            >
              <ChevronLeftIcon className="size-4" />
              <Trans>Back</Trans>
            </Button>
          )}
          <nav
            aria-label={t`Folder path`}
            className="flex min-w-0 flex-1 items-center gap-1 overflow-x-auto text-sm"
          >
            {folderTrail.map((crumb, index) => {
              const isLast = index === folderTrail.length - 1;
              return (
                <span
                  className="flex min-w-0 shrink-0 items-center gap-1"
                  key={`${crumb.id}-${index}`}
                >
                  {index > 0 && (
                    <ChevronRightIcon
                      aria-hidden
                      className="size-3.5 shrink-0 text-muted-foreground"
                    />
                  )}
                  {isLast ? (
                    <span
                      aria-current="location"
                      className="max-w-44 truncate font-medium text-foreground"
                    >
                      {crumb.name}
                    </span>
                  ) : (
                    <button
                      className="max-w-36 truncate rounded px-1 py-0.5 text-muted-foreground hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                      onClick={() => navigateToCrumb(index)}
                      type="button"
                    >
                      {crumb.name}
                    </button>
                  )}
                </span>
              );
            })}
          </nav>
        </div>

        <div className="relative shrink-0">
          <SearchIcon
            aria-hidden
            className="pointer-events-none absolute top-1/2 left-2.5 size-4 -translate-y-1/2 text-muted-foreground"
          />
          <Input
            aria-label={t`Filter this folder`}
            className="h-9 pl-8 text-sm"
            onChange={(event) => {
              pendingFocusIdsRef.current = null;
              setFilterQuery(event.target.value);
            }}
            placeholder={t`Filter this folder…`}
            type="search"
            value={filterQuery}
          />
        </div>

        <div
          className="min-h-56 flex-1 overflow-y-auto rounded-md border"
          onKeyDown={handleListKeyDown}
          ref={listRef}
        >
          {folderState.status === "loading" && (
            <div
              className="flex h-56 flex-col items-center justify-center gap-2 p-4 text-sm text-muted-foreground"
              role="status"
            >
              <Loader2Icon aria-hidden className="size-5 animate-spin" />
              <span>
                <Trans>Loading files…</Trans>
              </span>
            </div>
          )}

          {folderState.status === "error" && (
            <div
              className="flex h-56 flex-col items-center justify-center gap-3 p-4 text-center"
              role="alert"
            >
              <p className="text-sm text-destructive">
                <Trans>Could not load files from Raven Drive.</Trans>
              </p>
              <Button
                onClick={() => loadFolder(currentFolder.id)}
                size="sm"
                type="button"
                variant="outline"
              >
                <Trans>Try again</Trans>
              </Button>
            </div>
          )}

          {folderState.status === "unavailable" && (
            <div
              className="flex h-56 flex-col items-center justify-center gap-2 p-4 text-center"
              role="alert"
            >
              <p className="text-sm text-destructive">
                {getUnavailableMessage(folderState.reason, i18n)}
              </p>
            </div>
          )}

          {folderState.status === "ready" && folderState.items.length === 0 && (
            <div className="flex h-56 items-center justify-center p-4 text-sm text-muted-foreground">
              <Trans>This folder is empty.</Trans>
            </div>
          )}

          {folderState.status === "ready" && folderState.items.length > 0 && (
            <>
              {visibleItems.length === 0 ? (
                folderState.nextMarker ? (
                  <div className="flex h-48 flex-col items-center justify-center gap-3 p-4 text-center">
                    <p className="text-sm text-muted-foreground" role="status">
                      <Trans>No matches in the files loaded so far.</Trans>
                    </p>
                    {folderState.pageState.status === "more-error" ? (
                      <>
                        <p className="text-xs text-destructive" role="alert">
                          <Trans>Could not load more files.</Trans>
                        </p>
                        <Button
                          onClick={loadMore}
                          size="sm"
                          type="button"
                          variant="outline"
                        >
                          <Trans>Try again</Trans>
                        </Button>
                      </>
                    ) : (
                      <Button
                        data-drive-load-more
                        disabled={
                          folderState.pageState.status === "loading-more"
                        }
                        onClick={loadMore}
                        size="sm"
                        type="button"
                        variant="outline"
                      >
                        {folderState.pageState.status === "loading-more" && (
                          <ButtonLoader />
                        )}
                        <Trans>Load more</Trans>
                      </Button>
                    )}
                  </div>
                ) : (
                  <div
                    className="flex h-40 items-center justify-center p-4 text-sm text-muted-foreground"
                    role="status"
                  >
                    <Trans>No matching files in this folder.</Trans>
                  </div>
                )
              ) : (
                <ul className="divide-y">
                  {visibleItems.map((item) => {
                    if (item.kind === "folder") {
                      return (
                        <li key={item.id}>
                          <button
                            className="flex min-h-11 w-full items-center gap-3 px-3 py-2 text-left text-sm transition-colors hover:bg-muted/60 focus-visible:bg-muted/60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                            data-drive-item-control
                            data-drive-item-id={item.id}
                            onClick={() => openFolder(item)}
                            type="button"
                          >
                            <FolderIcon
                              aria-hidden
                              className="size-4 shrink-0 text-muted-foreground"
                            />
                            <span
                              className="min-w-0 flex-1 truncate font-medium"
                              title={item.name}
                            >
                              {item.name}
                            </span>
                            <ChevronRightIcon
                              aria-hidden
                              className="size-4 shrink-0 text-muted-foreground"
                            />
                          </button>
                        </li>
                      );
                    }

                    const alreadyAttached = isAlreadyAttached(item);
                    const isChecked = alreadyAttached || selected.has(item.id);
                    const sizeText = formatDriveFileSize(item.size);
                    const dateText = formatDriveUpdatedDate(
                      item.updatedAt,
                      i18n.locale,
                    );
                    const metaText = [sizeText, dateText]
                      .filter(Boolean)
                      .join(" · ");

                    return (
                      <li key={item.id}>
                        <button
                          aria-checked={isChecked}
                          className={cn(
                            "flex min-h-11 w-full items-center gap-3 px-3 py-2 text-left text-sm transition-colors hover:bg-muted/60 focus-visible:bg-muted/60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
                            isChecked && !alreadyAttached && "bg-muted/40",
                            alreadyAttached && "cursor-not-allowed opacity-60",
                          )}
                          data-drive-item-control
                          data-drive-item-id={item.id}
                          disabled={alreadyAttached}
                          onClick={() => toggleFile(item)}
                          role="checkbox"
                          type="button"
                        >
                          <span
                            aria-hidden
                            className={cn(
                              "flex size-4 shrink-0 items-center justify-center rounded-sm border",
                              isChecked
                                ? "border-primary bg-primary text-primary-foreground"
                                : "border-input bg-background",
                            )}
                          >
                            {isChecked && <CheckIcon className="size-3" />}
                          </span>
                          <FileIcon
                            aria-hidden
                            className="size-4 shrink-0 text-muted-foreground"
                          />
                          <span className="min-w-0 flex-1">
                            <span
                              className="block truncate font-medium"
                              title={item.name}
                            >
                              {item.name}
                            </span>
                            {metaText && (
                              <span className="block truncate text-xs text-muted-foreground">
                                {metaText}
                              </span>
                            )}
                          </span>
                          {alreadyAttached && (
                            <span className="shrink-0 text-xs text-muted-foreground">
                              <Trans>Attached</Trans>
                            </span>
                          )}
                        </button>
                      </li>
                    );
                  })}
                </ul>
              )}

              {visibleItems.length > 0 && folderState.nextMarker && (
                <div className="flex flex-col items-center gap-2 border-t p-3">
                  {folderState.pageState.status === "more-error" ? (
                    <>
                      <p className="text-xs text-destructive" role="alert">
                        <Trans>Could not load more files.</Trans>
                      </p>
                      <Button
                        onClick={loadMore}
                        size="sm"
                        type="button"
                        variant="outline"
                      >
                        <Trans>Try again</Trans>
                      </Button>
                    </>
                  ) : (
                    <Button
                      data-drive-load-more
                      disabled={folderState.pageState.status === "loading-more"}
                      onClick={loadMore}
                      size="sm"
                      type="button"
                      variant="outline"
                    >
                      {folderState.pageState.status === "loading-more" && (
                        <ButtonLoader />
                      )}
                      <Trans>Load more</Trans>
                    </Button>
                  )}
                </div>
              )}
            </>
          )}
        </div>

        <DialogFooter className="shrink-0 flex-row items-center justify-between gap-2 sm:justify-between">
          {selected.size > 0 ? (
            <Button
              onClick={() => setSelected(new Map())}
              size="sm"
              type="button"
              variant="ghost"
            >
              <Trans>Clear</Trans>
            </Button>
          ) : (
            <span />
          )}
          <div className="flex items-center gap-2">
            <Button
              onClick={() => onOpenChange(false)}
              size="sm"
              type="button"
              variant="outline"
            >
              <Trans>Cancel</Trans>
            </Button>
            <Button
              disabled={
                selected.size === 0 || folderState.status === "unavailable"
              }
              onClick={handleConfirm}
              size="sm"
              type="button"
            >
              {selected.size === 0 ? (
                <Trans>Attach</Trans>
              ) : (
                <Plural
                  one="Attach # file"
                  other="Attach # files"
                  value={selected.size}
                />
              )}
            </Button>
          </div>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

const DRIVE_UNAVAILABLE_MESSAGES: Record<string, MessageDescriptor> = {
  "Raven Drive can be added in settings.": msg`Raven Drive is turned off. You can turn it on in settings.`,
  "Raven Drive is not available for this account.": msg`Raven Drive is not available for this account.`,
  "Raven Drive is being set up. Try again in a minute.": msg`Raven Drive is being set up. Try again in a minute.`,
  "No Raven Drive is linked yet. Turn Raven Drive off and on in Settings to set it up. If that doesn't help, ask your administrator.": msg`No Raven Drive is linked yet. Turn Raven Drive off and on in Settings to set it up. If that doesn't help, ask your administrator.`,
  "Raven Drive is not set up on this server.": msg`Raven Drive is not set up on this server.`,
};

function getUnavailableMessage(reason: string | undefined, i18n: I18n) {
  if (reason) {
    const descriptor = DRIVE_UNAVAILABLE_MESSAGES[reason];
    if (descriptor) return i18n._(descriptor);
    return reason;
  }
  return i18n._(msg`Raven Drive is not available.`);
}

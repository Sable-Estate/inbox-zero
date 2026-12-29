"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import useSWR from "swr";
import { useRouter } from "next/navigation";
import { Trans, useLingui } from "@lingui/react/macro";
import { parseAsString, useQueryStates } from "nuqs";
import {
  ChevronLeftIcon,
  DownloadIcon,
  FolderPlusIcon,
  MoreHorizontalIcon,
  StarIcon,
  UploadIcon,
} from "lucide-react";
import { isPreviewableAttachment } from "@inboxzero/mail-ui/image-preview";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { LoadingContent } from "@/components/LoadingContent";
import {
  AttachmentPreviewProvider,
  useAttachmentPreview,
} from "@/components/email-list/AttachmentPreview";
import { toastError, toastSuccess } from "@/components/Toast";
import { EMAIL_ACCOUNT_HEADER } from "@/utils/config";
import { isEditableFileName } from "@/utils/collabora/config";
import { getActionErrorMessage } from "@/utils/error";
import type { GetRavenDriveSpacesResponse } from "@/app/api/user/raven-drive/spaces/route";
import type {
  GetRavenDriveFilesResponse,
  RavenDriveFileItem,
} from "@/app/api/user/raven-drive/files/route";
import {
  createRavenDriveFolderAction,
  deleteRavenDriveItemsAction,
  moveRavenDriveItemsAction,
  renameRavenDriveItemAction,
  restoreRavenDriveItemAction,
  shareRavenDriveItemAction,
  starRavenDriveItemAction,
  stopRavenDriveShareAction,
} from "@/utils/actions/raven-drive";
import { formatFileSize, formatWhen, type StorageFileItem } from "../file-list";
import { FileRow } from "../FileRow";
import { useIsPhone } from "../use-is-phone";
import { FileVersions } from "./FileVersions";
import { uploadFiles } from "./upload-client";
import { EditDocumentButton, NewDocumentMenu } from "./RavenDriveEditorButtons";

type Space = GetRavenDriveSpacesResponse["spaces"][number];
type Link = { shareId: string; expiresAt: string; url: string };

export function RavenDriveScreen() {
  return (
    <AttachmentPreviewProvider>
      <RavenDriveInner />
    </AttachmentPreviewProvider>
  );
}

function RavenDriveInner() {
  const { t } = useLingui();
  const router = useRouter();
  const isPhone = useIsPhone();
  const openPreview = useAttachmentPreview();
  const [params, setParams] = useQueryStates({
    space: parseAsString.withDefault(""),
    folder: parseAsString.withDefault(""),
    file: parseAsString.withDefault(""),
    bin: parseAsString.withDefault(""),
  });
  const {
    data: spaceData,
    error: spacesError,
    mutate: mutateSpaces,
  } = useSWR<GetRavenDriveSpacesResponse>(
    "/api/user/raven-drive/spaces",
    driveSpacesFetcher,
  );
  const spaces = useMemo(() => spaceData?.spaces ?? [], [spaceData]);
  const space =
    spaces.find((item) => item.id === params.space) ??
    spaces.find((item) => !item.unavailable);
  const fileKey = space
    ? ([
        `/api/user/raven-drive/files?${new URLSearchParams({ ...(space.kind === "team" ? { spaceId: space.id } : {}), ...(params.folder ? { folderId: params.folder } : {}) })}`,
        space.emailAccountId,
      ] as const)
    : null;
  const { data, error, mutate, isLoading } = useSWR<GetRavenDriveFilesResponse>(
    params.bin ? null : fileKey,
    driveFetcher,
  );
  const binKey =
    space && params.bin
      ? ([
          `/api/user/raven-drive/recycle-bin?${space.kind === "team" ? `spaceId=${encodeURIComponent(space.id)}` : ""}`,
          space.emailAccountId,
        ] as const)
      : null;
  const { data: binData, mutate: mutateBin } = useSWR<{
    items: (RavenDriveFileItem & { trashedAt?: string })[];
    nextMarker: string | null;
  }>(binKey, driveFetcher);
  const [moreItems, setMoreItems] = useState<
    Record<string, RavenDriveFileItem[]>
  >({});
  const [markers, setMarkers] = useState<Record<string, string | null>>({});
  const [loadingMore, setLoadingMore] = useState(false);
  const listKey = (params.bin ? binKey?.[0] : fileKey?.[0]) ?? "";
  const items = useMemo(
    () =>
      [
        ...((params.bin ? binData?.items : data?.items) ?? []),
        ...(moreItems[listKey] ?? []),
      ]
        .filter(
          (item, index, all) =>
            all.findIndex((candidate) => candidate.id === item.id) === index,
        )
        .sort((a, b) =>
          a.kind === b.kind
            ? a.name.localeCompare(b.name)
            : a.kind === "folder"
              ? -1
              : 1,
        ),
    [params.bin, binData, data, moreItems, listKey],
  );
  const listedOpenItem = items.find((item) => item.id === params.file) ?? null;
  const metadataKey =
    space && params.file && !listedOpenItem
      ? ([
          `/api/user/raven-drive/files/${encodeURIComponent(params.file)}?${new URLSearchParams({ metadata: "1", emailAccountId: space.emailAccountId, ...(space.kind === "team" ? { spaceId: space.id } : {}) })}`,
          space.emailAccountId,
        ] as const)
      : null;
  const { data: metadata } = useSWR<{ item: RavenDriveFileItem }>(
    metadataKey,
    driveFetcher,
  );
  const openItem = listedOpenItem ?? metadata?.item ?? null;
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [focused, setFocused] = useState<string | null>(null);
  const [dialog, setDialog] = useState<
    "new" | "rename" | "move" | "share" | null
  >(null);
  const [moving, setMoving] = useState<Record<string, boolean>>({});
  const [text, setText] = useState("");
  const fileInput = useRef<HTMLInputElement>(null);
  const folderInput = useRef<HTMLInputElement>(null);
  const rowRefs = useRef<Record<string, HTMLButtonElement | null>>({});
  const listRef = useRef<HTMLDivElement>(null);
  const backRef = useRef<HTMLButtonElement>(null);
  const phoneReturn = useRef<string | null>(null);

  const nextMarker =
    listKey in markers
      ? markers[listKey]
      : params.bin
        ? binData?.nextMarker
        : data?.nextMarker;
  const loadMore = useCallback(async () => {
    if (!space || !listKey || !nextMarker || loadingMore) return;
    setLoadingMore(true);
    try {
      const page = (await driveFetcher([
        `${listKey}&marker=${encodeURIComponent(nextMarker)}`,
        space.emailAccountId,
      ])) as GetRavenDriveFilesResponse;
      setMoreItems((current) => {
        const existing = [
          ...(params.bin ? (binData?.items ?? []) : (data?.items ?? [])),
          ...(current[listKey] ?? []),
        ];
        const seen = new Set(existing.map((item) => item.id));
        return {
          ...current,
          [listKey]: [
            ...(current[listKey] ?? []),
            ...page.items.filter((item) => {
              if (seen.has(item.id)) return false;
              seen.add(item.id);
              return true;
            }),
          ],
        };
      });
      setMarkers((current) => ({
        ...current,
        [listKey]: page.nextMarker,
      }));
    } finally {
      setLoadingMore(false);
    }
  }, [
    space,
    listKey,
    nextMarker,
    loadingMore,
    params.bin,
    binData?.items,
    data?.items,
  ]);

  const refresh = useCallback(() => {
    mutate();
    mutateBin();
    mutateSpaces();
  }, [mutate, mutateBin, mutateSpaces]);
  const resetLoadedPages = useCallback(() => {
    setMoreItems((current) => ({ ...current, [listKey]: [] }));
    setMarkers((current) => {
      const next = { ...current };
      delete next[listKey];
      return next;
    });
    setSelected(new Set());
  }, [listKey]);
  const startUpload = useCallback(
    async (files: File[], folderId?: string) => {
      if (!space || files.length === 0) return;
      await uploadFiles({
        files,
        folderId: folderId || params.folder || "root",
        spaceId: space.kind === "team" ? space.id : undefined,
        emailAccountId: space.emailAccountId,
        onFolder: async (name, parentFolderId) => {
          const result = await createRavenDriveFolderAction.bind(
            null,
            space.emailAccountId,
          )({
            name,
            parentFolderId,
            reuseExisting: true,
            spaceId: space.kind === "team" ? space.id : undefined,
          });
          if (result.data?.folder.id) return result.data.folder.id;
          throw new Error(getActionErrorMessage(result));
        },
      });
      resetLoadedPages();
      refresh();
    },
    [space, params.folder, resetLoadedPages, refresh],
  );

  useEffect(() => {
    if (space && params.space !== space.id)
      setParams((current) => ({ ...current, space: space.id }));
  }, [space, params.space, setParams]);
  useEffect(() => {
    if (spaceData?.availability === "setting_up" && spaces.length === 0) {
      const timer = setTimeout(() => mutateSpaces(), 5000);
      return () => clearTimeout(timer);
    }
  }, [spaceData, spaces.length, mutateSpaces]);
  useEffect(() => {
    if (focused) rowRefs.current[focused]?.focus();
  }, [focused]);
  useEffect(() => {
    if (!isPhone) return;
    if (openItem) backRef.current?.focus();
    else if (phoneReturn.current) {
      (rowRefs.current[phoneReturn.current] ?? listRef.current)?.focus();
      phoneReturn.current = null;
    }
  }, [isPhone, openItem]);

  const run = async (
    action:
      | Promise<DriveActionResult>
      | ((taskIds?: Record<string, string>) => Promise<DriveActionResult>),
    undo?: () => Promise<void>,
    onFailure?: (failures: DriveResult[]) => void,
    itemIds: string[] = [],
  ) => {
    if (itemIds.length > 0)
      setMoving((current) => ({
        ...current,
        ...Object.fromEntries(itemIds.map((id) => [id, true])),
      }));
    const clearMoving = () =>
      setMoving((current) => {
        const next = { ...current };
        for (const id of itemIds) delete next[id];
        return next;
      });
    let taskIds: Record<string, string> | undefined;
    const failures: DriveResult[] = [];
    try {
      for (;;) {
        const result = await (typeof action === "function"
          ? action(taskIds)
          : action);
        if (result.serverError || result.validationErrors) {
          clearMoving();
          toastError({ description: getActionErrorMessage(result) });
          onFailure?.([]);
          refresh();
          return null;
        }
        const entries = driveResults(result.data);
        failures.push(
          ...entries.filter(
            (entry) => entry.completed === false && !entry.item?.taskId,
          ),
        );
        const pending = entries.filter(
          (entry) => entry.completed === false && entry.item?.taskId,
        );
        if (pending.length > 0) {
          taskIds = Object.fromEntries(
            pending.map((entry) => [entry.item!.id, entry.item!.taskId!]),
          );
          setMoving((current) => ({
            ...current,
            ...Object.fromEntries(
              Object.keys(taskIds!).map((id) => [id, true]),
            ),
          }));
          await new Promise((resolve) => setTimeout(resolve, 1000));
          continue;
        }
        clearMoving();
        const failed =
          entries.find((entry) => entry.completed === false) ?? failures[0];
        if (failed) {
          toastError({
            description: failed.note ?? t`Raven Drive could not finish this.`,
          });
          onFailure?.(failures);
          refresh();
          return null;
        }
        resetLoadedPages();
        if (undo)
          toastSuccess({
            description: t`Done`,
            action: { label: t`Undo`, onClick: () => undo() },
          });
        refresh();
        return result.data;
      }
    } catch {
      toastError({ description: t`Raven Drive could not finish this.` });
      onFailure?.([]);
      refresh();
      return null;
    } finally {
      clearMoving();
    }
  };
  const remove = async (ids: string[]) => {
    if (!space) return;
    const previous = items.filter((item) => ids.includes(item.id));
    const result = await run(
      (taskIds) =>
        deleteRavenDriveItemsAction.bind(
          null,
          space.emailAccountId,
        )({
          itemIds: taskIds ? Object.keys(taskIds) : ids,
          taskIds,
          spaceId: space.kind === "team" ? space.id : undefined,
        }),
      async () => {
        for (const item of previous)
          await run((taskIds) =>
            restoreRavenDriveItemAction.bind(
              null,
              space!.emailAccountId,
            )({
              itemId: item.id,
              taskId: taskIds?.[item.id],
              spaceId: space!.kind === "team" ? space!.id : undefined,
            }),
          );
        refresh();
      },
      undefined,
      ids,
    );
    if (result !== null) {
      setMoreItems((current) => ({
        ...current,
        [listKey]: (current[listKey] ?? []).filter(
          (item) => !ids.includes(item.id),
        ),
      }));
      await mutate(
        (current) =>
          current
            ? {
                ...current,
                items: current.items.filter((item) => !ids.includes(item.id)),
              }
            : current,
        false,
      );
    }
    setSelected(new Set());
    setFocused((current) =>
      current && ids.includes(current) ? null : current,
    );
  };
  const move = async (ids: string[], toFolderId: string) => {
    if (!space) return;
    const previous = items.filter((item) => ids.includes(item.id));
    const activeSpace = space;
    await run(
      (taskIds) =>
        moveRavenDriveItemsAction.bind(
          null,
          activeSpace.emailAccountId,
        )({
          itemIds: taskIds ? Object.keys(taskIds) : ids,
          toFolderId,
          taskIds,
          spaceId: activeSpace.kind === "team" ? activeSpace.id : undefined,
        }),
      async () => {
        for (const item of previous)
          await run((taskIds) =>
            moveRavenDriveItemsAction.bind(
              null,
              activeSpace.emailAccountId,
            )({
              itemIds: [item.id],
              toFolderId: item.parentId || "root",
              taskIds,
              spaceId: activeSpace.kind === "team" ? activeSpace.id : undefined,
            }),
          );
        refresh();
      },
    );
    setDialog(null);
    setSelected(new Set());
  };
  const open = (item: RavenDriveFileItem) => {
    if (item.kind === "folder")
      setParams({ folder: item.id, file: null }, { history: "push" });
    else setParams({ file: item.id }, { history: "push" });
  };
  const downloadUrl =
    openItem && space
      ? `/api/user/raven-drive/files/${encodeURIComponent(openItem.id)}?${new URLSearchParams({ emailAccountId: space.emailAccountId, ...(space.kind === "team" ? { spaceId: space.id } : {}) })}`
      : "";
  const canPreview =
    openItem &&
    typeof openItem.size === "number" &&
    openItem.size <= 50 * 1024 * 1024 &&
    isPreviewableAttachment({
      mimeType: mimeOf(openItem),
      filename: openItem.name,
    });
  const preview = () => {
    if (!openItem || !space || !canPreview) return;
    openPreview({
      items: [
        {
          filename: openItem.name,
          mimeType: mimeOf(openItem),
          size: openItem.size || 0,
          url: downloadUrl,
          emailAccountId: space.emailAccountId,
        },
      ],
      index: 0,
    });
  };

  if (spacesError)
    return (
      <div className="p-6">
        <Trans>Could not load Raven Drive.</Trans>
      </div>
    );
  if (spaceData && !space) {
    return (
      <div className="p-6 text-sm text-muted-foreground">
        {spaceData.availability === "setting_up" ? (
          <Trans>
            Raven Drive is being set up. This page will check again.
          </Trans>
        ) : spaceData.availability === "not_linked" ? (
          <Trans>
            No Raven Drive is linked yet. Turn Raven Drive off and on in
            Settings to set it up. If that doesn't help, ask your administrator.
          </Trans>
        ) : (
          <Trans>Raven Drive is not available.</Trans>
        )}
      </div>
    );
  }

  const shownBin = Boolean(params.bin);
  const shownItems = items;
  const showList = !isPhone || !openItem;
  return (
    <div className="flex h-[calc(100svh-5rem)] max-[820px]:h-[calc(100svh-12rem)] flex-col">
      <div className="flex items-center justify-between gap-2 px-4 py-3">
        <h1 className="text-xl font-semibold">
          <Trans>Raven Drive</Trans>
        </h1>
        <div className="flex gap-1">
          {spaceData?.editor && space && (
            <NewDocumentMenu space={space} folderId={params.folder} />
          )}
          <Button
            variant="outline"
            className="min-h-[44px]"
            onClick={() => setDialog("new")}
          >
            <FolderPlusIcon className="size-4" />
            <Trans>New folder</Trans>
          </Button>
          <Button
            className="min-h-[44px]"
            onClick={() => fileInput.current?.click()}
          >
            <UploadIcon className="size-4" />
            <Trans>Upload</Trans>
          </Button>
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button
                variant="ghost"
                size="icon"
                aria-label={t`Upload options`}
                className="min-h-[44px] min-w-[44px]"
              >
                <MoreHorizontalIcon />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent>
              <DropdownMenuItem
                className="min-h-[44px]"
                onSelect={() => folderInput.current?.click()}
              >
                <Trans>Upload a folder</Trans>
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        </div>
      </div>
      <input
        ref={fileInput}
        type="file"
        multiple
        hidden
        onChange={(event) => {
          startUpload(Array.from(event.target.files ?? []));
          event.target.value = "";
        }}
      />
      <input
        ref={folderInput}
        type="file"
        multiple
        hidden
        {...{ webkitdirectory: "" }}
        onChange={(event) => {
          startUpload(Array.from(event.target.files ?? []));
          event.target.value = "";
        }}
      />
      <div className="flex min-h-0 flex-1">
        {showList && (
          <div className="flex min-h-0 w-full flex-col border-border min-[821px]:w-[clamp(320px,45vw,640px)] min-[821px]:shrink-0 min-[821px]:border-r">
            <div className="flex items-center gap-2 px-3 py-2">
              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <Button variant="ghost" className="min-h-[44px]">
                    {space?.name ?? t`Raven Drive`}
                  </Button>
                </DropdownMenuTrigger>
                <DropdownMenuContent className="w-80">
                  {spaces.map((item) => (
                    <DropdownMenuItem
                      className="min-h-[44px]"
                      key={item.id}
                      disabled={item.unavailable}
                      onSelect={() =>
                        setParams({
                          space: item.id,
                          folder: null,
                          file: null,
                          bin: null,
                        })
                      }
                    >
                      <span className="min-w-0 flex-1">
                        <span className="block truncate">{item.name}</span>
                        <span className="text-xs text-muted-foreground">
                          {item.unavailable ? (
                            <Trans>Unavailable</Trans>
                          ) : (
                            <>
                              {formatFileSize(item.usedBytes)} /{" "}
                              {formatFileSize(item.totalBytes)}
                            </>
                          )}
                        </span>
                      </span>
                    </DropdownMenuItem>
                  ))}
                  {space && (
                    <>
                      <DropdownMenuSeparator />
                      <DropdownMenuItem
                        className="min-h-[44px]"
                        onSelect={() =>
                          setParams({
                            bin: params.bin ? null : "1",
                            file: null,
                          })
                        }
                      >
                        <Trans>Recycle bin</Trans>
                      </DropdownMenuItem>
                    </>
                  )}
                  {space?.organizationId && (
                    <DropdownMenuItem
                      className="min-h-[44px]"
                      onSelect={() =>
                        router.push(
                          `/organization/${space.organizationId}/teams`,
                        )
                      }
                    >
                      <Trans>Manage teams</Trans>
                    </DropdownMenuItem>
                  )}
                </DropdownMenuContent>
              </DropdownMenu>
              {selected.size > 0 && (
                <>
                  <Button
                    variant="outline"
                    size="sm"
                    className="min-h-[44px]"
                    onClick={() => setDialog("move")}
                  >
                    <Trans>Move</Trans>
                  </Button>
                  <Button
                    variant="ghost"
                    size="sm"
                    className="min-h-[44px]"
                    onClick={() => remove([...selected])}
                  >
                    <Trans>Delete</Trans>
                  </Button>
                </>
              )}
            </div>
            <nav
              aria-label={t`Folder path`}
              className="flex min-h-[36px] items-center gap-1 overflow-x-auto px-3 text-sm text-muted-foreground"
            >
              <button
                type="button"
                className="min-h-[44px] shrink-0"
                onClick={() =>
                  setParams({ folder: null, file: null, bin: null })
                }
              >
                {space?.name}
              </button>
              {!shownBin &&
                data?.path?.map((part) => (
                  <span
                    key={part.id}
                    className="flex shrink-0 items-center gap-1"
                  >
                    /
                    <button
                      type="button"
                      className="min-h-[44px]"
                      onClick={() =>
                        setParams({
                          folder: part.id === space?.id ? null : part.id,
                          file: null,
                        })
                      }
                    >
                      {part.name}
                    </button>
                  </span>
                ))}
              {shownBin && (
                <span>
                  / <Trans>Recycle bin</Trans>
                </span>
              )}
            </nav>
            <div
              ref={listRef}
              data-testid="raven-drive-list"
              tabIndex={-1}
              onKeyDown={(event) => {
                const target = event.target;
                if (
                  target !== event.currentTarget &&
                  target !== rowRefs.current[focused ?? ""]
                )
                  return;
                const focusedIndex = shownItems.findIndex(
                  (item) => item.id === focused,
                );
                const focusedItem = shownItems[focusedIndex];
                if (event.key === "ArrowDown") {
                  event.preventDefault();
                  const nextIndex =
                    focusedIndex < 0
                      ? 0
                      : Math.min(focusedIndex + 1, shownItems.length - 1);
                  setFocused(shownItems[nextIndex]?.id ?? null);
                } else if (event.key === "ArrowUp") {
                  event.preventDefault();
                  const nextIndex =
                    focusedIndex < 0 ? 0 : Math.max(focusedIndex - 1, 0);
                  setFocused(shownItems[nextIndex]?.id ?? null);
                } else if (event.key === "Enter" && focusedItem)
                  open(focusedItem);
                else if (event.key === "Escape") setParams({ file: null });
                else if (event.key === "Delete" && focusedItem)
                  remove([focusedItem.id]);
                else if (event.key === "F2" && focusedItem) {
                  setParams({ file: focusedItem.id });
                  setText(focusedItem.name);
                  setDialog("rename");
                }
              }}
              onDragOver={(event) => event.preventDefault()}
              onDrop={(event) => {
                event.preventDefault();
                startUpload(Array.from(event.dataTransfer.files));
              }}
              onScroll={(event) => {
                const list = event.currentTarget;
                if (
                  list.scrollHeight - list.scrollTop - list.clientHeight <
                  120
                )
                  loadMore();
              }}
              className="min-h-0 flex-1 overflow-y-auto"
            >
              <LoadingContent loading={isLoading && !shownBin} error={error}>
                {shownItems.map((item) => (
                  <div
                    key={item.id}
                    className="group relative flex items-center"
                    draggable={!shownBin}
                    onDragStart={(event) =>
                      event.dataTransfer.setData(
                        "application/x-raven-drive",
                        item.id,
                      )
                    }
                    onDragOver={(event) => {
                      if (item.kind === "folder") event.preventDefault();
                    }}
                    onDrop={(event) => {
                      if (item.kind !== "folder") return;
                      event.preventDefault();
                      event.stopPropagation();
                      const dragged = event.dataTransfer.getData(
                        "application/x-raven-drive",
                      );
                      if (dragged) move([dragged], item.id);
                      else
                        startUpload(
                          Array.from(event.dataTransfer.files),
                          item.id,
                        );
                    }}
                  >
                    {!shownBin && (
                      <input
                        type="checkbox"
                        aria-label={t`Select ${item.name}`}
                        className="ml-2 size-[44px]"
                        checked={selected.has(item.id)}
                        onChange={() =>
                          setSelected((old) => {
                            const next = new Set(old);
                            if (next.has(item.id)) next.delete(item.id);
                            else next.add(item.id);
                            return next;
                          })
                        }
                      />
                    )}
                    <div className="min-w-0 flex-1">
                      <FileRow
                        file={toStorageFile(item)}
                        selected={openItem?.id === item.id}
                        focused={focused === item.id}
                        onOpen={() => open(item)}
                        onFocus={() => setFocused(item.id)}
                        rowRef={(element) => {
                          rowRefs.current[item.id] = element;
                        }}
                      />
                      {moving[item.id] && (
                        <span role="status" className="px-2 text-xs">
                          <Trans>Moving...</Trans>
                        </span>
                      )}
                    </div>
                    {!shownBin && space?.kind === "own" && (
                      <button
                        type="button"
                        aria-label={item.starred ? t`Remove star` : t`Add star`}
                        className="min-h-[44px] min-w-[44px]"
                        onClick={() =>
                          run(
                            starRavenDriveItemAction.bind(
                              null,
                              space.emailAccountId,
                            )({ itemId: item.id, starred: !item.starred }),
                          )
                        }
                      >
                        <StarIcon
                          className={
                            item.starred ? "size-4 fill-current" : "size-4"
                          }
                        />
                      </button>
                    )}
                    {shownBin && (
                      <Button
                        variant="outline"
                        size="sm"
                        className="mr-2 min-h-[44px]"
                        onClick={() =>
                          run((taskIds) =>
                            restoreRavenDriveItemAction.bind(
                              null,
                              space!.emailAccountId,
                            )({
                              itemId: item.id,
                              taskId: taskIds?.[item.id],
                              spaceId:
                                space!.kind === "team" ? space!.id : undefined,
                            }),
                          )
                        }
                      >
                        <Trans>Restore</Trans>
                      </Button>
                    )}
                  </div>
                ))}
                {nextMarker && (
                  <Button
                    variant="ghost"
                    className="m-2 min-h-[44px]"
                    disabled={loadingMore}
                    onClick={loadMore}
                  >
                    <Trans>Show more</Trans>
                  </Button>
                )}
                {shownItems.length === 0 && (
                  <p className="p-6 text-sm text-muted-foreground">
                    <Trans>This folder is empty.</Trans>
                  </p>
                )}
              </LoadingContent>
            </div>
          </div>
        )}
        {(!isPhone || openItem) && (
          <div className="flex min-w-0 flex-1 flex-col">
            {openItem && space ? (
              <>
                <div className="flex items-center gap-2 border-b px-4 py-3">
                  {isPhone && (
                    <Button
                      ref={backRef}
                      variant="ghost"
                      size="icon"
                      aria-label={t`Back`}
                      className="min-h-[44px] min-w-[44px]"
                      onClick={() => {
                        phoneReturn.current = openItem.id;
                        setParams({ file: null });
                      }}
                    >
                      <ChevronLeftIcon />
                    </Button>
                  )}
                  <h2 className="min-w-0 flex-1 truncate text-lg font-semibold">
                    {openItem.name}
                  </h2>
                  <DropdownMenu>
                    <DropdownMenuTrigger asChild>
                      <Button
                        variant="ghost"
                        size="icon"
                        aria-label={t`More actions`}
                        className="min-h-[44px] min-w-[44px]"
                      >
                        <MoreHorizontalIcon />
                      </Button>
                    </DropdownMenuTrigger>
                    <DropdownMenuContent>
                      <DropdownMenuItem
                        className="min-h-[44px]"
                        onSelect={() => {
                          setText(openItem.name);
                          setDialog("rename");
                        }}
                      >
                        <Trans>Rename</Trans>
                      </DropdownMenuItem>
                      <DropdownMenuItem
                        className="min-h-[44px]"
                        onSelect={() => {
                          setSelected(new Set([openItem.id]));
                          setDialog("move");
                        }}
                      >
                        <Trans>Move</Trans>
                      </DropdownMenuItem>
                      {space.canShare && (
                        <DropdownMenuItem
                          className="min-h-[44px]"
                          onSelect={() => setDialog("share")}
                        >
                          <Trans>Share</Trans>
                        </DropdownMenuItem>
                      )}
                      <DropdownMenuItem
                        className="min-h-[44px]"
                        onSelect={() => remove([openItem.id])}
                      >
                        <Trans>Delete</Trans>
                      </DropdownMenuItem>
                    </DropdownMenuContent>
                  </DropdownMenu>
                </div>
                <div className="space-y-4 p-4">
                  <p className="text-sm text-muted-foreground">
                    {formatFileSize(openItem.size ?? null)} ·{" "}
                    {formatWhen(openItem.updatedAt ?? null)}
                  </p>
                  <div className="flex flex-wrap gap-2">
                    {spaceData?.editor && (
                      <EditDocumentButton
                        space={space}
                        fileId={openItem.id}
                        fileName={openItem.name}
                      />
                    )}
                    {canPreview && (
                      <Button
                        variant={
                          spaceData?.editor && isEditableFileName(openItem.name)
                            ? "outline"
                            : "default"
                        }
                        className="min-h-[44px]"
                        onClick={preview}
                      >
                        <Trans>Open</Trans>
                      </Button>
                    )}
                    <Button variant="outline" asChild className="min-h-[44px]">
                      <a href={downloadUrl} download={openItem.name}>
                        <DownloadIcon className="size-4" />
                        <Trans>Download</Trans>
                      </a>
                    </Button>
                    <FileVersions
                      fileId={openItem.id}
                      name={openItem.name}
                      mimeType={mimeOf(openItem)}
                      emailAccountId={space.emailAccountId}
                      spaceId={space.kind === "team" ? space.id : undefined}
                      onRestored={refresh}
                    />
                  </div>
                </div>
              </>
            ) : (
              <div className="hidden flex-1 items-center justify-center text-sm text-muted-foreground md:flex">
                <Trans>Select a file to open it</Trans>
              </div>
            )}
          </div>
        )}
      </div>
      <Dialog
        open={dialog !== null}
        onOpenChange={(openState) => !openState && setDialog(null)}
      >
        <DialogContent>
          <DialogTitle>
            {dialog === "new"
              ? t`New folder`
              : dialog === "rename"
                ? t`Rename`
                : dialog === "move"
                  ? t`Move`
                  : t`Share`}
          </DialogTitle>
          {(dialog === "new" || dialog === "rename") && (
            <form
              onSubmit={async (event) => {
                event.preventDefault();
                if (!space) return;
                if (dialog === "new")
                  await run(
                    createRavenDriveFolderAction.bind(
                      null,
                      space.emailAccountId,
                    )({
                      name: text,
                      parentFolderId: params.folder || undefined,
                      spaceId: space.kind === "team" ? space.id : undefined,
                    }),
                  );
                else if (openItem) {
                  const oldName = openItem.name;
                  await run(
                    renameRavenDriveItemAction.bind(
                      null,
                      space.emailAccountId,
                    )({
                      itemId: openItem.id,
                      newName: text,
                      spaceId: space.kind === "team" ? space.id : undefined,
                    }),
                    async () => {
                      await run(
                        renameRavenDriveItemAction.bind(
                          null,
                          space.emailAccountId,
                        )({
                          itemId: openItem.id,
                          newName: oldName,
                          spaceId: space.kind === "team" ? space.id : undefined,
                        }),
                      );
                      refresh();
                    },
                  );
                }
                setDialog(null);
                setText("");
              }}
            >
              <Input
                autoFocus
                value={text}
                onChange={(event) => setText(event.target.value)}
              />
              <Button type="submit" className="mt-4 min-h-[44px]">
                <Trans>Save</Trans>
              </Button>
            </form>
          )}
          {dialog === "move" && space && (
            <MoveDialog
              current={space}
              initialFolder={params.folder || "root"}
              selected={selected}
              onMove={(folder) => move([...selected], folder)}
              onCreate={async (name, parentFolderId) => {
                const result = await createRavenDriveFolderAction.bind(
                  null,
                  space.emailAccountId,
                )({
                  name,
                  parentFolderId,
                  spaceId: space.kind === "team" ? space.id : undefined,
                });
                if (!result.data?.folder.id)
                  throw new Error(getActionErrorMessage(result));
                return result.data.folder.id;
              }}
            />
          )}
          {dialog === "share" && openItem && space && (
            <ShareDialog
              item={openItem}
              space={space}
              defaults={spaceData!.share}
              onDone={refresh}
            />
          )}
        </DialogContent>
      </Dialog>
    </div>
  );
}

function MoveDialog({
  current,
  initialFolder,
  selected,
  onMove,
  onCreate,
}: {
  current: Space;
  initialFolder: string;
  selected: Set<string>;
  onMove: (folder: string) => void;
  onCreate: (name: string, parentFolderId: string) => Promise<string>;
}) {
  const { t } = useLingui();
  const [folder, setFolder] = useState(initialFolder);
  const [listing, setListing] = useState<GetRavenDriveFilesResponse>();
  const [creating, setCreating] = useState(false);
  const [name, setName] = useState("");
  const [createError, setCreateError] = useState("");
  const [loadingMore, setLoadingMore] = useState(false);
  const requestSequence = useRef(0);
  const paging = useRef<string | null>(null);
  const load = useCallback(
    async (marker?: string) => {
      if (marker && paging.current === folder) return;
      const requestId = ++requestSequence.current;
      if (marker) {
        paging.current = folder;
        setLoadingMore(true);
      }
      try {
        const page = (await driveFetcher([
          `/api/user/raven-drive/files?${new URLSearchParams({ folderId: folder, ...(current.kind === "team" ? { spaceId: current.id } : {}), ...(marker ? { marker } : {}) })}`,
          current.emailAccountId,
        ])) as GetRavenDriveFilesResponse;
        if (requestId !== requestSequence.current) return;
        setListing((previous) =>
          marker && previous
            ? {
                ...page,
                items: [
                  ...new Map(
                    [...previous.items, ...page.items].map((item) => [
                      item.id,
                      item,
                    ]),
                  ).values(),
                ],
              }
            : page,
        );
      } finally {
        if (marker && paging.current === folder) paging.current = null;
        if (requestId === requestSequence.current) setLoadingMore(false);
      }
    },
    [current, folder],
  );
  useEffect(() => {
    setListing(undefined);
    load().catch(() => undefined);
  }, [load]);
  const blocked = (path: { id: string }[]) =>
    path.some((part) => selected.has(part.id));
  return (
    <div className="w-full max-w-full space-y-3">
      <nav
        aria-label={t`Folder path`}
        className="flex items-center gap-1 overflow-x-auto text-sm"
      >
        <button
          type="button"
          className="min-h-[44px] shrink-0"
          onClick={() => setFolder("root")}
        >
          {current.name}
        </button>
        {listing?.path?.map((part) => (
          <span key={part.id} className="flex shrink-0 items-center gap-1">
            /
            <button
              type="button"
              className="min-h-[44px]"
              onClick={() => setFolder(part.id)}
            >
              {part.name}
            </button>
          </span>
        ))}
      </nav>
      <div className="max-h-64 overflow-y-auto">
        {listing?.items
          .filter((item) => item.kind === "folder")
          .map((item) => (
            <button
              type="button"
              key={item.id}
              disabled={
                selected.has(item.id) ||
                blocked([...(listing.path ?? []), item])
              }
              className="block min-h-[44px] w-full rounded px-2 text-left hover:bg-muted disabled:opacity-50"
              onClick={() => setFolder(item.id)}
            >
              {item.name}
            </button>
          ))}
        {listing?.nextMarker && (
          <Button
            variant="ghost"
            disabled={loadingMore}
            onClick={() => load(listing.nextMarker!)}
          >
            <Trans>Show more</Trans>
          </Button>
        )}
      </div>
      {creating ? (
        <form
          className="flex gap-2"
          onSubmit={async (event) => {
            event.preventDefault();
            setCreateError("");
            try {
              await onCreate(name, folder);
              setName("");
              setCreating(false);
              await load();
            } catch (error) {
              setCreateError(
                error instanceof Error
                  ? error.message
                  : t`Raven Drive could not finish this.`,
              );
            }
          }}
        >
          <Input
            autoFocus
            aria-label={t`Folder name`}
            value={name}
            onChange={(event) => setName(event.target.value)}
          />
          <Button type="submit" disabled={!name.trim()}>
            <Trans>Save</Trans>
          </Button>
          {createError && (
            <p role="alert" className="text-sm text-destructive">
              {createError}
            </p>
          )}
        </form>
      ) : (
        <Button variant="outline" onClick={() => setCreating(true)}>
          <Trans>New folder</Trans>
        </Button>
      )}
      <Button
        className="min-h-[44px] w-full"
        disabled={selected.has(folder) || blocked(listing?.path ?? [])}
        onClick={() => onMove(folder)}
      >
        <Trans>Move here</Trans>
      </Button>
    </div>
  );
}

function ShareDialog({
  item,
  space,
  defaults,
  onDone,
}: {
  item: RavenDriveFileItem;
  space: Space;
  defaults: GetRavenDriveSpacesResponse["share"];
  onDone: () => void;
}) {
  const { t } = useLingui();
  const [expiresAt, setExpiresAt] = useState(defaults.defaultDate);
  const key = `/api/user/raven-drive/shares?${new URLSearchParams({ itemId: item.id, ...(space.kind === "team" ? { spaceId: space.id } : {}) })}`;
  const { data, mutate } = useSWR<{ links: Link[] }>(
    [key, space.emailAccountId] as const,
    driveFetcher,
  );
  const copy = async (url: string) => {
    await navigator.clipboard.writeText(url);
    toastSuccess({ description: t`Link copied` });
  };
  return (
    <div className="space-y-4">
      <label htmlFor="raven-share-end" className="block text-sm">
        <Trans>End date</Trans>
        <Input
          id="raven-share-end"
          type="date"
          max={defaults.maxDate}
          value={expiresAt}
          onChange={(event) => setExpiresAt(event.target.value)}
        />
      </label>
      <Button
        className="min-h-[44px]"
        onClick={async () => {
          const result = await shareRavenDriveItemAction.bind(
            null,
            space.emailAccountId,
          )({
            itemId: item.id,
            expiresAt,
            spaceId: space.kind === "team" ? space.id : undefined,
          });
          if (result.data) {
            await copy(result.data.url);
            mutate();
            onDone();
          } else toastError({ description: getActionErrorMessage(result) });
        }}
      >
        <Trans>Copy link</Trans>
      </Button>
      {data?.links.map((link) => (
        <div
          key={link.shareId}
          className="flex items-center gap-2 border-t pt-2 text-sm"
        >
          <span className="flex-1">
            <Trans>Ends {formatWhen(link.expiresAt)}</Trans>
          </span>
          <Button
            variant="outline"
            size="sm"
            className="min-h-[44px]"
            onClick={() => copy(link.url)}
          >
            <Trans>Copy</Trans>
          </Button>
          <Button
            variant="ghost"
            size="sm"
            className="min-h-[44px]"
            onClick={async () => {
              try {
                const result = await stopRavenDriveShareAction.bind(
                  null,
                  space.emailAccountId,
                )({ shareId: link.shareId });
                if (!result.data) {
                  toastError({ description: getActionErrorMessage(result) });
                  return;
                }
                mutate();
              } catch {
                toastError({
                  description: t`Raven Drive could not finish this.`,
                });
              }
            }}
          >
            <Trans>Stop sharing</Trans>
          </Button>
        </div>
      ))}
    </div>
  );
}

type DriveActionResult = {
  data?: unknown;
} & Parameters<typeof getActionErrorMessage>[0];

type DriveResult = {
  completed?: boolean;
  note?: string;
  item?: { id: string; taskId?: string };
};

function driveResults(data: unknown): DriveResult[] {
  if (!data || typeof data !== "object") return [];
  if ("results" in data && Array.isArray(data.results))
    return data.results as DriveResult[];
  return [data as DriveResult];
}

function toStorageFile(item: RavenDriveFileItem): StorageFileItem {
  return {
    id: item.id,
    fileId: item.id,
    emailAccountId: "",
    name: item.name,
    source: "raven_drive",
    sourceLabel: "Raven Drive",
    mimeType: item.kind === "folder" ? null : mimeOf(item),
    folder: item.kind === "folder" ? "Folder" : null,
    sizeBytes: item.size ?? null,
    modifiedAt:
      item.trashedAt || item.updatedAt
        ? new Date(item.trashedAt ?? item.updatedAt!)
        : null,
    link: null,
    sourceMessageId: null,
    owner: null,
    sourceSenderName: null,
    spaceId: null,
    spaceName: null,
    openUrl: null,
  };
}

async function driveSpacesFetcher(url: string) {
  const response = await fetch(url);
  if (!response.ok) throw new Error("Could not load Raven Drive.");
  return response.json();
}

async function driveFetcher([url, emailAccountId]: readonly [string, string]) {
  const response = await fetch(url, {
    headers: { [EMAIL_ACCOUNT_HEADER]: emailAccountId },
  });
  if (!response.ok) throw new Error("Could not load Raven Drive.");
  return response.json();
}

function mimeOf(item: RavenDriveFileItem) {
  const extension = item.name.split(".").pop()?.toLowerCase();
  if (extension === "pdf") return "application/pdf";
  if (extension === "csv") return "text/csv";
  if (extension === "png") return "image/png";
  if (extension === "jpg" || extension === "jpeg") return "image/jpeg";
  if (extension === "gif") return "image/gif";
  if (extension === "tif" || extension === "tiff") return "image/tiff";
  if (extension === "webp") return "image/webp";
  return "application/octet-stream";
}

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
import { uploadFiles } from "./upload-client";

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
  } = useSWR<GetRavenDriveSpacesResponse>("/api/user/raven-drive/spaces");
  const spaces = useMemo(() => spaceData?.spaces ?? [], [spaceData]);
  const space = spaces.find((item) => item.id === params.space) ?? spaces[0];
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
  }>(binKey, driveFetcher);
  const items = useMemo(
    () =>
      [...(data?.items ?? [])].sort((a, b) =>
        a.kind === b.kind
          ? a.name.localeCompare(b.name)
          : a.kind === "folder"
            ? -1
            : 1,
      ),
    [data],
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
  const [focused, setFocused] = useState(0);
  const [dialog, setDialog] = useState<
    "new" | "rename" | "move" | "share" | null
  >(null);
  const [moving, setMoving] = useState<Record<string, boolean>>({});
  const [text, setText] = useState("");
  const fileInput = useRef<HTMLInputElement>(null);
  const folderInput = useRef<HTMLInputElement>(null);
  const rowRefs = useRef<(HTMLButtonElement | null)[]>([]);

  const refresh = useCallback(() => {
    mutate();
    mutateBin();
    mutateSpaces();
  }, [mutate, mutateBin, mutateSpaces]);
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
      refresh();
    },
    [space, params.folder, refresh],
  );

  useEffect(() => {
    if (space && params.space !== space.id) setParams({ space: space.id });
  }, [space, params.space, setParams]);
  useEffect(() => {
    if (spaceData?.availability === "not_linked" && spaces.length === 0) {
      const timer = setTimeout(() => mutateSpaces(), 5000);
      return () => clearTimeout(timer);
    }
  }, [spaceData, spaces.length, mutateSpaces]);
  useEffect(() => {
    rowRefs.current[focused]?.focus();
  }, [focused]);

  const run = async (
    action: Promise<{
      data?: unknown;
      serverError?: unknown;
      validationErrors?: unknown;
    }>,
    undo?: () => Promise<void>,
  ) => {
    const result = await action;
    if (result.serverError || result.validationErrors) {
      toastError({ description: getActionErrorMessage(result) });
      refresh();
      return null;
    }
    const asyncResults = (
      result.data as
        | { results?: { completed?: boolean; note?: string }[] }
        | undefined
    )?.results;
    if (asyncResults?.some((entry) => entry.completed === false)) {
      toastError({
        description:
          asyncResults.find((entry) => entry.completed === false)?.note ??
          t`Raven Drive is still working on this. Try again shortly.`,
      });
      refresh();
      return result.data;
    }
    if (undo)
      toastSuccess({
        description: t`Done`,
        action: { label: t`Undo`, onClick: () => undo() },
      });
    refresh();
    return result.data;
  };
  const remove = async (ids: string[]) => {
    if (!space) return;
    const previous = items.filter((item) => ids.includes(item.id));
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
    await run(
      deleteRavenDriveItemsAction.bind(
        null,
        space.emailAccountId,
      )({
        itemIds: ids,
        spaceId: space.kind === "team" ? space.id : undefined,
      }),
      async () => {
        for (const item of previous)
          await restoreRavenDriveItemAction.bind(
            null,
            space!.emailAccountId,
          )({
            itemId: item.id,
            spaceId: space!.kind === "team" ? space!.id : undefined,
          });
        refresh();
      },
    );
    setSelected(new Set());
  };
  const move = async (ids: string[], toFolderId: string) => {
    if (!space) return;
    const previous = items.filter((item) => ids.includes(item.id));
    const activeSpace = space;
    const attempt = async (taskIds?: Record<string, string>) => {
      setMoving(Object.fromEntries(ids.map((id) => [id, true])));
      const result = await moveRavenDriveItemsAction.bind(
        null,
        activeSpace.emailAccountId,
      )({
        itemIds: ids,
        toFolderId,
        taskIds,
        spaceId: activeSpace.kind === "team" ? activeSpace.id : undefined,
      });
      if (result.serverError || result.validationErrors || !result.data) {
        setMoving({});
        toastError({ description: getActionErrorMessage(result) });
        refresh();
        return;
      }
      const results = result.data.results as {
        item?: { id: string; moved: boolean; taskId?: string };
        note?: string;
      }[];
      const nextTasks = Object.fromEntries(
        results.flatMap((entry) =>
          entry.item?.taskId ? [[entry.item.id, entry.item.taskId]] : [],
        ),
      );
      if (Object.keys(nextTasks).length > 0) {
        setMoving(
          Object.fromEntries(Object.keys(nextTasks).map((id) => [id, true])),
        );
        setTimeout(() => attempt(nextTasks), 1000);
        return;
      }
      setMoving({});
      const clash = results.find((entry) => entry.item && !entry.item.moved);
      if (clash?.note) toastError({ description: clash.note });
      else
        toastSuccess({
          description: t`Done`,
          action: {
            label: t`Undo`,
            onClick: async () => {
              for (const item of previous)
                await moveRavenDriveItemsAction.bind(
                  null,
                  activeSpace.emailAccountId,
                )({
                  itemIds: [item.id],
                  toFolderId: item.parentId || "root",
                  spaceId:
                    activeSpace.kind === "team" ? activeSpace.id : undefined,
                });
              refresh();
            },
          },
        });
      refresh();
    };
    await attempt();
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
  const preview = () => {
    if (
      !openItem ||
      !space ||
      !isPreviewableAttachment({
        mimeType: mimeOf(openItem),
        filename: openItem.name,
      })
    )
      return;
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
        {spaceData.availability === "not_linked" ? (
          <Trans>
            Raven Drive is being set up. This page will check again.
          </Trans>
        ) : (
          <Trans>Raven Drive is not available.</Trans>
        )}
      </div>
    );
  }

  const shownBin = Boolean(params.bin);
  const shownItems = shownBin ? (binData?.items ?? []) : items;
  const showList = !isPhone || !openItem;
  return (
    <div className="flex h-[calc(100svh-5rem)] max-[820px]:h-[calc(100svh-12rem)] flex-col">
      <div className="flex items-center justify-between gap-2 px-4 py-3">
        <h1 className="text-xl font-semibold">
          <Trans>Raven Drive</Trans>
        </h1>
        <div className="flex gap-1">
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
              <DropdownMenuItem onSelect={() => folderInput.current?.click()}>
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
          <div className="flex min-h-0 w-full flex-col border-border md:w-[clamp(320px,45vw,640px)] md:shrink-0 md:border-r">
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
                      key={item.id}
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
                          {formatFileSize(item.usedBytes)} /{" "}
                          {formatFileSize(item.totalBytes)}
                        </span>
                      </span>
                    </DropdownMenuItem>
                  ))}
                  {space && (
                    <>
                      <DropdownMenuSeparator />
                      <DropdownMenuItem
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
                    onClick={() => setDialog("move")}
                  >
                    <Trans>Move</Trans>
                  </Button>
                  <Button
                    variant="ghost"
                    size="sm"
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
                className="min-h-[36px] shrink-0"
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
                      className="min-h-[36px]"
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
              data-testid="raven-drive-list"
              tabIndex={-1}
              onKeyDown={(event) => {
                if (
                  event.target instanceof HTMLInputElement ||
                  event.target instanceof HTMLTextAreaElement
                )
                  return;
                if (event.key === "ArrowDown") {
                  event.preventDefault();
                  setFocused(Math.min(focused + 1, shownItems.length - 1));
                } else if (event.key === "ArrowUp") {
                  event.preventDefault();
                  setFocused(Math.max(focused - 1, 0));
                } else if (event.key === "Enter" && shownItems[focused])
                  open(shownItems[focused]);
                else if (event.key === "Escape") setParams({ file: null });
                else if (event.key === "Delete" && openItem)
                  remove([openItem.id]);
                else if (event.key === "F2" && openItem) {
                  setText(openItem.name);
                  setDialog("rename");
                }
              }}
              onDragOver={(event) => event.preventDefault()}
              onDrop={(event) => {
                event.preventDefault();
                startUpload(Array.from(event.dataTransfer.files));
              }}
              className="min-h-0 flex-1 overflow-y-auto"
            >
              <LoadingContent loading={isLoading && !shownBin} error={error}>
                {shownItems.map((item, index) => (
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
                        className="ml-2 size-4"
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
                        focused={focused === index}
                        onOpen={() => open(item)}
                        onFocus={() => setFocused(index)}
                        rowRef={(element) => {
                          rowRefs.current[index] = element;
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
                        className="min-h-[44px] min-w-[36px]"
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
                          run(
                            restoreRavenDriveItemAction.bind(
                              null,
                              space!.emailAccountId,
                            )({
                              itemId: item.id,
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
                      variant="ghost"
                      size="icon"
                      aria-label={t`Back`}
                      className="min-h-[44px] min-w-[44px]"
                      onClick={() => setParams({ file: null })}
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
                        onSelect={() => {
                          setText(openItem.name);
                          setDialog("rename");
                        }}
                      >
                        <Trans>Rename</Trans>
                      </DropdownMenuItem>
                      <DropdownMenuItem
                        onSelect={() => {
                          setSelected(new Set([openItem.id]));
                          setDialog("move");
                        }}
                      >
                        <Trans>Move</Trans>
                      </DropdownMenuItem>
                      {space.canShare && (
                        <DropdownMenuItem onSelect={() => setDialog("share")}>
                          <Trans>Share</Trans>
                        </DropdownMenuItem>
                      )}
                      <DropdownMenuItem onSelect={() => remove([openItem.id])}>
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
                  <div className="flex gap-2">
                    {isPreviewableAttachment({
                      mimeType: mimeOf(openItem),
                      filename: openItem.name,
                    }) && (
                      <Button className="min-h-[44px]" onClick={preview}>
                        <Trans>Open</Trans>
                      </Button>
                    )}
                    <Button variant="outline" asChild className="min-h-[44px]">
                      <a href={downloadUrl} download={openItem.name}>
                        <DownloadIcon className="size-4" />
                        <Trans>Download</Trans>
                      </a>
                    </Button>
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
                      await renameRavenDriveItemAction.bind(
                        null,
                        space.emailAccountId,
                      )({
                        itemId: openItem.id,
                        newName: oldName,
                        spaceId: space.kind === "team" ? space.id : undefined,
                      });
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
              onMove={(folder) => move([...selected], folder)}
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
  onMove,
}: {
  current: Space;
  onMove: (folder: string) => void;
}) {
  const [folder, setFolder] = useState("root");
  return (
    <div className="space-y-3">
      <p className="text-sm text-muted-foreground">
        <Trans>Move to the top of {current.name}, or enter a folder ID.</Trans>
      </p>
      <Input
        value={folder}
        onChange={(event) => setFolder(event.target.value)}
      />
      <Button className="min-h-[44px]" onClick={() => onMove(folder)}>
        <Trans>Move</Trans>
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
          <Button variant="outline" size="sm" onClick={() => copy(link.url)}>
            <Trans>Copy</Trans>
          </Button>
          <Button
            variant="ghost"
            size="sm"
            onClick={async () => {
              await stopRavenDriveShareAction.bind(
                null,
                space.emailAccountId,
              )({ shareId: link.shareId });
              mutate();
            }}
          >
            <Trans>Stop sharing</Trans>
          </Button>
        </div>
      ))}
    </div>
  );
}

function toStorageFile(item: RavenDriveFileItem): StorageFileItem {
  return {
    id: item.id,
    fileId: item.id,
    emailAccountId: "",
    name: item.name,
    source: "raven_drive",
    sourceLabel: item.kind === "folder" ? "Folder" : "",
    mimeType: item.kind === "folder" ? null : mimeOf(item),
    folder: item.kind === "folder" ? "Folder" : null,
    sizeBytes: item.size ?? null,
    modifiedAt: item.updatedAt ? new Date(item.updatedAt) : null,
    link: null,
    sourceMessageId: null,
    owner: null,
    sourceSenderName: null,
  };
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
  if (extension === "webp") return "image/webp";
  return "application/octet-stream";
}

"use client";

import { useState } from "react";
import useSWRInfinite from "swr/infinite";
import { useSWRConfig } from "swr";
import { Trans, useLingui } from "@lingui/react/macro";
import { DownloadIcon, HistoryIcon } from "lucide-react";
import { isPreviewableAttachment } from "@inboxzero/mail-ui/image-preview";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog";
import { useAttachmentPreview } from "@/components/email-list/AttachmentPreview";
import { toastError, toastSuccess } from "@/components/Toast";
import { EMAIL_ACCOUNT_HEADER } from "@/utils/config";
import { formatFileSize } from "../file-list";

type Version = {
  id: string;
  size?: number;
  createdAt?: string;
  createdBy?: string;
  isLatest: boolean;
};
type VersionPage = { versions: Version[]; nextMarker?: string };
type RestoreAnswer = {
  restored: boolean;
  current?: Version;
  previous?: Version;
};

const MAX_PREVIEW_BYTES = 50 * 1024 * 1024;

export function FileVersions({
  fileId,
  name,
  mimeType,
  emailAccountId,
  spaceId,
  onRestored,
}: {
  fileId: string;
  name: string;
  mimeType: string;
  emailAccountId: string;
  spaceId?: string;
  onRestored: () => void;
}) {
  const { t } = useLingui();
  const openPreview = useAttachmentPreview();
  const { mutate: mutateAll } = useSWRConfig();
  const [open, setOpen] = useState(false);
  const [restoring, setRestoring] = useState<string | null>(null);

  const base = `/api/user/raven-drive/files/${encodeURIComponent(fileId)}/versions`;
  const query = (extra?: Record<string, string>) =>
    new URLSearchParams({
      emailAccountId,
      ...(spaceId ? { spaceId } : {}),
      ...extra,
    }).toString();

  const { data, error, size, setSize, isLoading, isValidating, mutate } =
    useSWRInfinite<VersionPage>(
      (_index, previous: VersionPage | null) => {
        if (!open) return null;
        if (previous && !previous.nextMarker) return null;
        return [
          `${base}?${query(previous?.nextMarker ? { marker: previous.nextMarker } : {})}`,
          emailAccountId,
        ];
      },
      async ([url, account]: readonly [string, string]) => {
        const response = await fetch(url, {
          headers: { [EMAIL_ACCOUNT_HEADER]: account },
        });
        if (!response.ok) throw new Error("Could not load earlier versions.");
        return response.json();
      },
      { revalidateFirstPage: true },
    );

  const versions = data?.flatMap((page) => page.versions) ?? [];
  const hasMore = !!data?.at(-1)?.nextMarker;
  const loaded = !!data && !isLoading;

  const restore = async (versionId: string) => {
    if (restoring) return;
    setRestoring(versionId);
    try {
      const answer = await postRestore(versionId);
      // The page-level toast, with its Undo, cannot be reached behind an open panel.
      setOpen(false);
      await mutate();
      refreshFile();
      onRestored();
      const before = answer.previous;
      toastSuccess({
        description: answer.restored
          ? t`Restored`
          : answer.current?.id === versionId
            ? t`This version is already current.`
            : t`The file changed, so nothing was restored. Try again.`,
        action:
          answer.restored && before
            ? {
                label: t`Undo`,
                onClick: async () => {
                  try {
                    await postRestore(before.id);
                    mutate();
                    refreshFile();
                    onRestored();
                  } catch {
                    toastError({ description: t`Could not undo.` });
                  }
                },
              }
            : undefined,
      });
    } catch {
      mutate();
      toastError({ description: t`Could not restore this version.` });
    } finally {
      setRestoring(null);
    }
  };

  const postRestore = async (versionId: string): Promise<RestoreAnswer> => {
    const response = await fetch(
      `${base}/${encodeURIComponent(versionId)}/restore?${query()}`,
      { method: "POST", headers: { [EMAIL_ACCOUNT_HEADER]: emailAccountId } },
    );
    if (!response.ok) throw new Error("restore failed");
    return response.json();
  };

  const refreshFile = () =>
    mutateAll(
      (key) =>
        Array.isArray(key) &&
        typeof key[0] === "string" &&
        key[0].startsWith(
          `/api/user/raven-drive/files/${encodeURIComponent(fileId)}?`,
        ),
    );

  const versionUrl = (versionId: string) =>
    `${base}/${encodeURIComponent(versionId)}?${query()}`;

  const preview = (version: Version) =>
    openPreview({
      items: [
        {
          filename: name,
          mimeType,
          size: version.size ?? 0,
          url: versionUrl(version.id),
          emailAccountId,
        },
      ],
      index: 0,
    });

  const canPreview = (version: Version) =>
    typeof version.size === "number" &&
    version.size <= MAX_PREVIEW_BYTES &&
    isPreviewableAttachment({ mimeType, filename: name });

  return (
    <>
      <Button
        variant="outline"
        className="min-h-[44px]"
        onClick={() => setOpen(true)}
      >
        <HistoryIcon className="size-4" />
        <Trans>Earlier versions</Trans>
      </Button>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent className="max-h-[90dvh] w-[calc(100vw-1.5rem)] max-w-lg overflow-y-auto">
          <DialogTitle>
            <Trans>Earlier versions</Trans>
          </DialogTitle>
          {error && (
            <p className="text-sm text-muted-foreground">
              <Trans>Could not load earlier versions.</Trans>
            </p>
          )}
          {!error && !loaded && (
            <p className="text-sm text-muted-foreground">
              <Trans>Loading…</Trans>
            </p>
          )}
          {loaded && versions.length <= 1 && !hasMore && (
            <p className="text-sm text-muted-foreground">
              <Trans>No earlier versions yet.</Trans>
            </p>
          )}
          {loaded && (versions.length > 1 || hasMore) && (
            <>
              <ul className="divide-y">
                {versions.map((version) => (
                  <li key={version.id} className="space-y-2 py-3">
                    <div className="flex flex-wrap items-baseline gap-x-2 text-sm">
                      <span className="font-medium">
                        {formatVersionDate(version.createdAt)}
                      </span>
                      {version.createdBy && (
                        <span className="text-muted-foreground">
                          {version.createdBy}
                        </span>
                      )}
                      {typeof version.size === "number" && (
                        <span className="text-muted-foreground">
                          {formatFileSize(version.size)}
                        </span>
                      )}
                      {version.isLatest && (
                        <span className="rounded bg-muted px-1.5 py-0.5 text-xs">
                          <Trans>Current</Trans>
                        </span>
                      )}
                    </div>
                    {!version.isLatest && (
                      <div className="flex flex-wrap gap-2">
                        {canPreview(version) && (
                          <Button
                            size="sm"
                            variant="outline"
                            className="min-h-[44px]"
                            onClick={() => preview(version)}
                          >
                            <Trans>Open</Trans>
                          </Button>
                        )}
                        <Button
                          size="sm"
                          variant="outline"
                          asChild
                          className="min-h-[44px]"
                        >
                          <a href={versionUrl(version.id)} download={name}>
                            <DownloadIcon className="size-4" />
                            <Trans>Download</Trans>
                          </a>
                        </Button>
                        <Button
                          size="sm"
                          className="min-h-[44px]"
                          disabled={restoring !== null}
                          onClick={() => restore(version.id)}
                        >
                          <Trans>Restore</Trans>
                        </Button>
                      </div>
                    )}
                  </li>
                ))}
              </ul>
              {hasMore && (
                <Button
                  variant="outline"
                  className="min-h-[44px]"
                  disabled={isValidating}
                  onClick={() => setSize(size + 1)}
                >
                  <Trans>Show more</Trans>
                </Button>
              )}
            </>
          )}
        </DialogContent>
      </Dialog>
    </>
  );
}

function formatVersionDate(value: string | undefined) {
  if (!value) return "";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "";
  return date.toLocaleString([], { dateStyle: "medium", timeStyle: "short" });
}

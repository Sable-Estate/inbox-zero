"use client";

import useSWR from "swr";
import { Trans, useLingui } from "@lingui/react/macro";
import { DownloadIcon, FileIcon } from "lucide-react";
import { Button } from "@/components/ui/button";
import { HtmlEmail, PlainEmail } from "@/components/email-list/EmailContents";
import type { GetProjectItemResponse } from "@/app/api/user/projects/[projectId]/items/[shareId]/route";
import { formatFileSize, formatWhen } from "../storage/file-list";
import type { Person } from "@/utils/projects/content";

// An item opened inside the project, from the stored copy.
export function ItemReader({
  projectId,
  shareId,
  onOpenItem,
}: {
  projectId: string;
  shareId: string;
  onOpenItem: (shareId: string) => void;
}) {
  const { t } = useLingui();
  const { data, error } = useSWR<GetProjectItemResponse>(
    `/api/user/projects/${projectId}/items/${shareId}`,
    { revalidateOnFocus: false },
  );
  if (error || data?.status === "unreachable")
    return (
      <p role="status" className="p-4 text-sm text-muted-foreground">
        <Trans>Projects can&apos;t be reached right now</Trans>
      </p>
    );
  if (data?.status === "unavailable")
    return (
      <p className="p-4 text-sm text-muted-foreground">
        <Trans>This page isn&apos;t available</Trans>
      </p>
    );
  if (!data)
    return (
      <p className="p-4 text-sm text-muted-foreground">
        <Trans>Loading…</Trans>
      </p>
    );

  const item = data.data;
  if (item.kind === "file") {
    return (
      <div className="min-h-0 flex-1 overflow-y-auto px-4 py-4">
        <h2 className="flex items-center gap-2 text-lg font-semibold">
          <FileIcon aria-hidden className="size-5" />
          <span className="min-w-0 truncate">{item.title}</span>
        </h2>
        <p className="mt-1 text-sm text-muted-foreground">
          {[
            item.mime,
            formatFileSize(item.size),
            item.sharedBy ?? t`Former colleague`,
          ]
            .filter(Boolean)
            .join(" · ")}
        </p>
        <Button asChild className="mt-4 min-h-[44px]">
          <a
            href={`/api/user/projects/${projectId}/items/${shareId}/file`}
            download
          >
            <DownloadIcon aria-hidden className="mr-2 size-4" />
            <Trans>Download</Trans>
          </a>
        </Button>
      </div>
    );
  }

  return (
    <div className="min-h-0 flex-1 overflow-y-auto px-4 py-4">
      <h2 className="text-lg font-semibold">{item.title || "—"}</h2>
      <dl className="mt-2 space-y-0.5 text-sm text-muted-foreground">
        <Line label={<Trans>From</Trans>} people={item.from} />
        <Line label={<Trans>To</Trans>} people={item.to} />
        {item.cc.length > 0 && (
          <Line label={<Trans>Cc</Trans>} people={item.cc} />
        )}
        <div className="flex gap-2">
          <dt className="w-10 shrink-0">
            <Trans>Date</Trans>
          </dt>
          <dd>{item.sentAt ? formatWhen(item.sentAt) : ""}</dd>
        </div>
      </dl>
      <div className="mt-4">
        {item.html ? (
          <HtmlEmail html={item.html} messageId={shareId} />
        ) : (
          <PlainEmail text={item.text ?? ""} />
        )}
      </div>
      {item.attachments.length > 0 && (
        <ul className="mt-4 space-y-1">
          {item.attachments.map((file) => (
            <li key={file.id}>
              <button
                type="button"
                onClick={() => onOpenItem(file.id)}
                className="flex min-h-[44px] w-full items-center gap-2 rounded-md border border-border px-3 text-left text-sm hover:bg-accent"
              >
                <FileIcon aria-hidden className="size-4 shrink-0" />
                <span className="min-w-0 flex-1 truncate">{file.name}</span>
                {file.size !== null && (
                  <span className="text-xs text-muted-foreground">
                    {formatFileSize(file.size)}
                  </span>
                )}
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

function Line({ label, people }: { label: React.ReactNode; people: Person[] }) {
  return (
    <div className="flex gap-2">
      <dt className="w-10 shrink-0">{label}</dt>
      <dd className="min-w-0 break-words">
        {people.map((p) => p.name ?? p.address).join(", ")}
      </dd>
    </div>
  );
}

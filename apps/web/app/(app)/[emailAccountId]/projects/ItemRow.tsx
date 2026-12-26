"use client";

import Link from "next/link";
import type { MessageDescriptor } from "@lingui/core";
import { msg } from "@lingui/core/macro";
import { Trans, useLingui } from "@lingui/react/macro";
import {
  ExternalLinkIcon,
  FileIcon,
  MailIcon,
  MoreHorizontalIcon,
  Trash2Icon,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { formatFileSize, formatWhen } from "../storage/file-list";
import { prefixPath } from "@/utils/path";
import { cn } from "@/utils";
import type { ProjectItemView } from "@/utils/projects/read";

export function ItemRow({
  item,
  emailAccountId,
  canRemove,
  isPhone,
  indent,
  onOpen,
  onRemove,
  onRetry,
}: {
  item: ProjectItemView;
  emailAccountId: string;
  canRemove: boolean;
  isPhone: boolean;
  indent?: boolean;
  onOpen: () => void;
  onRemove: () => void;
  onRetry: () => void;
}) {
  const { t, i18n } = useLingui();
  const Icon = item.kind === "email" ? MailIcon : FileIcon;
  const former = t`Former colleague`;
  const waiting = item.state !== "ready";
  const title = item.title || (waiting ? t`Untitled` : t`No subject`);
  const detail =
    item.kind === "file" && item.size !== null ? formatFileSize(item.size) : "";

  return (
    <div
      className={cn(
        "flex items-center border-b border-border hover:bg-accent",
        indent && "pl-6",
      )}
    >
      <button
        type="button"
        onClick={onOpen}
        disabled={waiting}
        className="block min-w-0 flex-1 px-3 py-2.5 text-left focus:bg-accent focus:outline-none disabled:cursor-default"
      >
        <span className="flex items-center gap-2">
          <Icon aria-hidden className="size-4 shrink-0 text-muted-foreground" />
          <span className="min-w-0 flex-1 truncate text-sm font-medium">
            {title}
          </span>
          <span className="shrink-0 text-xs text-muted-foreground">
            {item.sentAt ? formatWhen(item.sentAt) : ""}
          </span>
        </span>
        <span className="mt-0.5 flex items-center gap-2 pl-6 text-xs text-muted-foreground">
          <span className="min-w-0 flex-1 truncate">
            {item.state === "adding" && <Trans>Adding…</Trans>}
            {item.state === "failed" && (
              <>
                <Trans>Couldn&apos;t be added</Trans>
                {failReasonText(item.failReason, i18n)
                  ? ` · ${failReasonText(item.failReason, i18n)}`
                  : ""}
              </>
            )}
            {item.state === "ready" && (
              <Trans>Added by {item.sharedBy.name ?? former}</Trans>
            )}
            {item.state === "ready" &&
              canRemove &&
              item.failReason === "removal_failed" &&
              ` · ${failReasonText(item.failReason, i18n)}`}
            {detail ? ` · ${detail}` : ""}
          </span>
          {item.mine && item.state === "ready" && (
            <span className="shrink-0">
              <Trans>You</Trans>
            </span>
          )}
        </span>
      </button>
      {item.state === "failed" && item.mine && (
        <Button
          variant="outline"
          size="sm"
          onClick={onRetry}
          className={cn("mr-1", isPhone && "min-h-[44px]")}
        >
          <Trans>Try again</Trans>
        </Button>
      )}
      {(canRemove || item.openInEmails) && (
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button
              variant="ghost"
              size="icon"
              aria-label={t`More actions`}
              className="min-h-[44px] min-w-[44px]"
            >
              <MoreHorizontalIcon className="size-4" />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end">
            {item.openInEmails && (
              <DropdownMenuItem asChild>
                <Link
                  href={`${prefixPath(emailAccountId, "/mail")}?thread-id=${encodeURIComponent(item.threadId ?? item.openInEmails.messageId)}`}
                >
                  <ExternalLinkIcon aria-hidden className="mr-2 size-4" />
                  <Trans>Open in Emails</Trans>
                </Link>
              </DropdownMenuItem>
            )}
            {canRemove && (
              <DropdownMenuItem onSelect={onRemove}>
                <Trash2Icon aria-hidden className="mr-2 size-4" />
                <Trans>Remove</Trans>
              </DropdownMenuItem>
            )}
          </DropdownMenuContent>
        </DropdownMenu>
      )}
    </div>
  );
}

const FAIL_REASONS = {
  deleted: msg`It was deleted or moved to the trash.`,
  too_large: msg`It is too large (over 100 MB).`,
  unlinked: msg`Its mailbox or drive is no longer linked.`,
  timeout: msg`It took more than a day.`,
  refused: msg`It can't be shared here.`,
  removed: msg`It was taken out of the project while it was being added.`,
  withdraw_failed: msg`The earlier copy couldn't be taken back from the project.`,
  removal_failed: msg`Couldn't be taken out. Try Remove again.`,
};

function failReasonText(
  reason: string | null,
  i18n: { _: (descriptor: MessageDescriptor) => string },
) {
  const descriptor = FAIL_REASONS[reason as keyof typeof FAIL_REASONS];
  return descriptor ? i18n._(descriptor) : "";
}

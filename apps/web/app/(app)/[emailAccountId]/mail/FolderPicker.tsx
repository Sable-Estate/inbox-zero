"use client";

import { useLingui } from "@lingui/react/macro";
import { msg } from "@lingui/core/macro";
import { CheckIcon, ChevronDownIcon } from "lucide-react";
import { useRouter, useSearchParams } from "next/navigation";
import {
  MAIL_FOLDERS,
  getFolderUrl,
} from "@/app/(app)/[emailAccountId]/mail/mail-picker-urls";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { useAccount } from "@/providers/EmailAccountProvider";

const FOLDER_LABELS = {
  inbox: msg`Inbox`,
  draft: msg`Drafts`,
  scheduled: msg`Scheduled`,
  sent: msg`Sent`,
  snoozed: msg`Snoozed`,
  archive: msg`Archive`,
  spam: msg`Spam`,
  trash: msg`Bin`,
  starred: msg`Starred`,
} as const;

/** Above the list: the name of the folder opens the eight folders and Starred. */
export function FolderPicker({
  counts,
}: {
  counts?: Partial<Record<string, number>>;
}) {
  const { i18n } = useLingui();
  const router = useRouter();
  const params = useSearchParams();
  const search = params.toString();
  const { emailAccountId } = useAccount();
  const current =
    params.get("labelId") || params.get("folderId")
      ? null
      : (params.get("type") ?? "inbox");
  const currentFolder = MAIL_FOLDERS.find((folder) => folder.type === current);

  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button className="gap-1.5" size="xs-2" variant="ghost">
          {currentFolder
            ? i18n._(FOLDER_LABELS[currentFolder.type])
            : i18n._(msg`Folders`)}
          <ChevronDownIcon aria-hidden className="size-3" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="min-w-52">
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
              {counts?.[folder.type] ? (
                <span className="text-muted-foreground text-xs tabular-nums">
                  {counts[folder.type]}
                </span>
              ) : null}
              {current === folder.type ? (
                <CheckIcon className="size-3.5" />
              ) : null}
            </DropdownMenuItem>
          </div>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

"use client";

import { touchTarget } from "@/components/email-list/touch-target";
import { useState } from "react";
import { Trans, useLingui } from "@lingui/react/macro";
import { CheckIcon, ChevronDownIcon } from "lucide-react";
import { useRouter, useSearchParams } from "next/navigation";
import { AllAccountsSelectionDialog } from "@/app/(app)/[emailAccountId]/mail/AllAccountsSelectionDialog";
import {
  getAllMailboxesUrl,
  getSingleMailboxUrl,
} from "@/app/(app)/[emailAccountId]/mail/mail-picker-urls";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { usePickerCounts } from "@/app/(app)/[emailAccountId]/mail/use-picker-counts";
import { threadsQueryToPredicate } from "@/utils/mail-engine/threads-query";
import { useAccounts } from "@/hooks/useAccounts";
import { useAccount } from "@/providers/EmailAccountProvider";
import { getMailboxDisplays } from "@/utils/mailbox/mailbox-display";

const ALL = "all";
const UNREAD = threadsQueryToPredicate({ type: "unread" });

/** Above the list: all mailboxes, or one. Shows nothing for a single mailbox. */
export function MailboxPicker({
  isAllAccounts,
  joinedAccountIds,
}: {
  isAllAccounts: boolean;
  /** The mailboxes "All mailboxes" joins; their unread is shown beside it. */
  joinedAccountIds: string[];
}) {
  const { t } = useLingui();
  const router = useRouter();
  const search = useSearchParams().toString();
  const { emailAccountId } = useAccount();
  const { data, mutate } = useAccounts();
  const [isChoosing, setIsChoosing] = useState(false);
  const [open, setOpen] = useState(false);

  const accounts = (data?.emailAccounts ?? []).filter(
    (account) => account.account.disconnectedAt === null,
  );
  const unreadCounts = usePickerCounts({
    enabled: open,
    requests: [
      ...accounts.map((account) => ({
        id: account.id,
        accountIds: [account.id],
        predicate: UNREAD,
      })),
      ...(joinedAccountIds.length
        ? [{ id: ALL, accountIds: joinedAccountIds, predicate: UNREAD }]
        : []),
    ],
  });
  if (accounts.length < 2) return null;

  const displays = new Map(
    getMailboxDisplays(accounts).map((display) => [display.id, display]),
  );
  const active = displays.get(emailAccountId);

  return (
    <>
      <DropdownMenu onOpenChange={setOpen} open={open}>
        <DropdownMenuTrigger asChild>
          <Button
            className={`gap-1.5 ${touchTarget}`}
            size="xs-2"
            variant="ghost"
          >
            {isAllAccounts || !active ? (
              <Trans>All mailboxes</Trans>
            ) : (
              <>
                <ColorSquare color={active.color.value} />
                <span className="max-w-32 truncate">{active.name}</span>
              </>
            )}
            <ChevronDownIcon aria-hidden className="size-3" />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="start" className="min-w-64">
          <DropdownMenuItem
            onSelect={() =>
              router.push(getAllMailboxesUrl(emailAccountId, search))
            }
          >
            <span className="flex-1">
              <Trans>All mailboxes</Trans>
            </span>
            <Unread value={unreadCounts.get(ALL)?.total} />
            {isAllAccounts ? <CheckIcon className="size-3.5" /> : null}
          </DropdownMenuItem>
          {accounts.map((account) => {
            const display = displays.get(account.id);
            return (
              <DropdownMenuItem
                key={account.id}
                onSelect={() =>
                  router.push(getSingleMailboxUrl(account.id, search))
                }
              >
                <ColorSquare color={display?.color.value} />
                <span className="min-w-0 flex-1">
                  <span className="block truncate">{display?.name}</span>
                  <span className="block truncate text-muted-foreground text-xs">
                    {account.email}
                  </span>
                </span>
                <Unread value={unreadCounts.get(account.id)?.total} />
                {!isAllAccounts && account.id === emailAccountId ? (
                  <CheckIcon className="size-3.5" />
                ) : null}
              </DropdownMenuItem>
            );
          })}
          <DropdownMenuSeparator />
          <DropdownMenuItem onSelect={() => setIsChoosing(true)}>
            {t`Choose mailboxes`}
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
      {isChoosing ? (
        <AllAccountsSelectionDialog
          emailAccounts={data?.emailAccounts ?? []}
          onClose={() => setIsChoosing(false)}
          onSaved={mutate}
        />
      ) : null}
    </>
  );
}

function ColorSquare({ color }: { color?: string }) {
  return (
    <span
      aria-hidden
      className="size-2.5 shrink-0 rounded-[3px]"
      style={{ backgroundColor: color }}
    />
  );
}

/** The number of unread conversations; unknown or none shows nothing. */
function Unread({ value }: { value: number | undefined }) {
  if (!value) return null;
  return (
    <span className="text-muted-foreground text-xs tabular-nums">{value}</span>
  );
}

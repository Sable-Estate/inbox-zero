"use client";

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
import { useAccounts } from "@/hooks/useAccounts";
import { useAccount } from "@/providers/EmailAccountProvider";
import { getMailboxDisplays } from "@/utils/mailbox/mailbox-display";

/** Above the list: all mailboxes, or one. Shows nothing for a single mailbox. */
export function MailboxPicker({
  isAllAccounts,
  unreadByAccount,
}: {
  isAllAccounts: boolean;
  unreadByAccount?: Record<string, number>;
}) {
  const { t } = useLingui();
  const router = useRouter();
  const search = useSearchParams().toString();
  const { emailAccountId } = useAccount();
  const { data, mutate } = useAccounts();
  const [isChoosing, setIsChoosing] = useState(false);

  const accounts = (data?.emailAccounts ?? []).filter(
    (account) => account.account.disconnectedAt === null,
  );
  if (accounts.length < 2) return null;

  const displays = new Map(
    getMailboxDisplays(accounts).map((display) => [display.id, display]),
  );
  const active = displays.get(emailAccountId);

  return (
    <>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button className="gap-1.5" size="xs-2" variant="ghost">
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
            {isAllAccounts ? <CheckIcon className="size-3.5" /> : null}
          </DropdownMenuItem>
          {accounts.map((account) => {
            const display = displays.get(account.id);
            const unread = unreadByAccount?.[account.id];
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
                {unread ? (
                  <span className="text-muted-foreground text-xs tabular-nums">
                    {unread}
                  </span>
                ) : null}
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

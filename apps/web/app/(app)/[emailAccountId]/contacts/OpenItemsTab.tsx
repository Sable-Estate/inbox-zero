"use client";

import { useRef, useState } from "react";
import useSWR from "swr";
import { Trans, useLingui } from "@lingui/react/macro";
import { MoreHorizontalIcon } from "lucide-react";
import type { GetOpenItemsResponse } from "@/app/api/user/people/[contactId]/open-items/route";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { toastError, toastUndo } from "@/components/Toast";
import { useAccount } from "@/providers/EmailAccountProvider";
import { undoContactDecisionAction } from "@/utils/actions/contact-linkedin";
import { decideOpenItemAction } from "@/utils/actions/people";
import type { OpenItemDecisionBody } from "@/utils/actions/people.validation";
import { getActionErrorMessage } from "@/utils/error";
import type { OpenItemView } from "@/utils/people/open-items";
import { cn } from "@/utils";
import { formatWhen } from "../storage/file-list";

type Action = OpenItemDecisionBody["action"];

// What is waiting between you and this person, in two groups. One click, at
// once, with Undo; the list is read again when the answer is in.
export function OpenItemsTab({
  contactId,
  first,
  isPhone,
}: {
  contactId: string;
  first: string;
  isPhone: boolean;
}) {
  const { t } = useLingui();
  const { emailAccountId } = useAccount();
  const { data, mutate, isLoading } = useSWR<GetOpenItemsResponse>(
    `/api/user/people/${encodeURIComponent(contactId)}/open-items`,
    { revalidateOnFocus: false },
  );
  // What was clicked and is not yet read back: threads gone or moved.
  const [pending, setPending] = useState<
    Record<string, { action: Action; click: number }>
  >({});
  const clicks = useRef(0);

  // Only the click that set an entry clears it: a newer click on the same item
  // keeps its own.
  const settle = async (thread: string, click: number) => {
    await mutate();
    setPending((now) => {
      if (now[thread]?.click !== click) return now;
      const { [thread]: _gone, ...rest } = now;
      return rest;
    });
  };

  const decide = async (item: OpenItemView, action: Action) => {
    const click = ++clicks.current;
    setPending((now) => ({ ...now, [item.thread]: { action, click } }));
    let result: Awaited<ReturnType<typeof decideOpenItemAction>> | undefined;
    try {
      result = await decideOpenItemAction(emailAccountId, {
        action,
        thread: item.thread,
        contactId,
      });
    } catch {
      result = undefined;
    }
    const decisionId = result?.data?.decisionId;
    if (!decisionId) {
      toastError({
        description: getActionErrorMessage({
          serverError: result?.serverError,
        } as Parameters<typeof getActionErrorMessage>[0]),
      });
      await settle(item.thread, click);
      return;
    }
    toastUndo({
      message:
        action === "done"
          ? t`Marked as done`
          : action === "keep"
            ? t`Kept in the list`
            : t`You are waiting for ${first}`,
      onUndo: async () => {
        let undone: Awaited<ReturnType<typeof undoContactDecisionAction>>;
        try {
          undone = await undoContactDecisionAction(emailAccountId, {
            decisionId,
          });
        } catch {
          toastError({ description: getActionErrorMessage({}) });
          return;
        }
        if (!undone || undone.serverError || undone.validationErrors) {
          toastError({
            description: getActionErrorMessage({
              serverError: undone?.serverError,
            } as Parameters<typeof getActionErrorMessage>[0]),
          });
          return;
        }
        await mutate();
      },
    });
    await settle(item.thread, click);
  };

  if (isLoading || !data)
    return (
      <p className="px-4 py-4 text-sm text-muted-foreground">
        <Trans>Loading…</Trans>
      </p>
    );
  if (data.status === "unreachable")
    return (
      <div
        role="status"
        className="flex items-center gap-2 border-b border-border bg-muted/40 px-4 py-2 text-sm"
      >
        <span className="min-w-0 flex-1">
          <Trans>Contacts can&apos;t be reached right now</Trans>
        </span>
        <Button
          variant="outline"
          size="sm"
          onClick={() => mutate()}
          className={cn(isPhone && "min-h-[44px]")}
        >
          <Trans>Try again</Trans>
        </Button>
      </div>
    );
  if (data.status !== "ok")
    return (
      <p className="px-4 py-4 text-sm text-muted-foreground">
        <Trans>This page isn&apos;t available</Trans>
      </p>
    );

  const shown = data.data
    .filter((item) => pending[item.thread]?.action !== "done")
    .map((item) =>
      pending[item.thread]?.action === "them_waiting"
        ? { ...item, waitingOn: "them" as const }
        : item,
    );
  if (shown.length === 0)
    return (
      <p className="px-4 py-4 text-sm text-muted-foreground">
        <Trans>Nothing is waiting between you and {first}.</Trans>
      </p>
    );
  const groups = [
    {
      key: "me",
      title: t`Waiting for you`,
      items: shown.filter((i) => i.waitingOn === "me"),
    },
    {
      key: "them",
      title: t`Waiting for ${first}`,
      items: shown.filter((i) => i.waitingOn === "them"),
    },
  ];

  return (
    <div>
      {groups
        .filter((group) => group.items.length > 0)
        .map((group) => (
          <section key={group.key}>
            <h3 className="border-b border-border bg-muted/40 px-4 py-1.5 text-xs font-medium text-muted-foreground">
              {group.title}
            </h3>
            {group.items.map((item) => (
              <div
                key={item.thread}
                className={cn(
                  "flex items-center gap-2 border-b border-border px-4 py-2.5",
                  item.quiet && "text-muted-foreground",
                )}
              >
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-sm font-medium">
                    {item.title ?? t`An email`}
                  </span>
                  <span className="block truncate text-xs text-muted-foreground">
                    {formatWhen(item.date)}
                  </span>
                </span>
                <Button
                  variant="outline"
                  size="sm"
                  disabled={Boolean(pending[item.thread])}
                  onClick={() => decide(item, "done")}
                  className={cn(isPhone && "min-h-[44px]")}
                >
                  <Trans>Done</Trans>
                </Button>
                <DropdownMenu>
                  <DropdownMenuTrigger asChild>
                    <Button
                      variant="ghost"
                      size="icon"
                      aria-label={t`More actions`}
                      disabled={Boolean(pending[item.thread])}
                      className="min-h-[44px] min-w-[44px]"
                    >
                      <MoreHorizontalIcon className="size-5" />
                    </Button>
                  </DropdownMenuTrigger>
                  <DropdownMenuContent align="end">
                    <DropdownMenuItem onSelect={() => decide(item, "keep")}>
                      <Trans>Keep in the list</Trans>
                    </DropdownMenuItem>
                    {item.waitingOn === "me" && (
                      <DropdownMenuItem
                        onSelect={() => decide(item, "them_waiting")}
                      >
                        <Trans>I&apos;m waiting for them</Trans>
                      </DropdownMenuItem>
                    )}
                  </DropdownMenuContent>
                </DropdownMenu>
              </div>
            ))}
          </section>
        ))}
    </div>
  );
}

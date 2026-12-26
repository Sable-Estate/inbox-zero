"use client";

import Link from "next/link";
import { Trans, useLingui } from "@lingui/react/macro";
import { Loader2Icon } from "lucide-react";
import { Button } from "@/components/ui/button";
import { prefixPath } from "@/utils/path";

export function WaitingActions({
  name,
  emailAccountId,
  currentAccountId,
  working,
  onDone,
  onFollowUp,
}: {
  name: string;
  emailAccountId: string;
  currentAccountId: string;
  working: boolean;
  onDone: () => void;
  onFollowUp: () => void;
}) {
  const { t } = useLingui();
  return (
    <>
      <Button
        aria-label={t`Done with ${name}`}
        className="h-11 min-w-11"
        onClick={onDone}
        size="sm"
        variant="outline"
      >
        <Trans>Done</Trans>
      </Button>
      {emailAccountId === currentAccountId ? (
        <Button
          aria-busy={working}
          aria-label={t`Follow up with ${name}`}
          className="h-11 min-w-11"
          disabled={working}
          onClick={onFollowUp}
          size="sm"
          variant="outline"
        >
          {working ? (
            <Loader2Icon
              aria-hidden="true"
              className="mr-1.5 size-4 animate-spin"
            />
          ) : null}
          <Trans>Follow up</Trans>
        </Button>
      ) : (
        // The window only shows for the mailbox in the address.
        <Button
          aria-label={t`Follow up with ${name}`}
          asChild
          className="h-11 min-w-11"
          size="sm"
          variant="outline"
        >
          <Link href={prefixPath(emailAccountId, "/today")}>
            <Trans>Follow up</Trans>
          </Link>
        </Button>
      )}
    </>
  );
}

"use client";

import { Trans, useLingui } from "@lingui/react/macro";
import Link from "next/link";
import { useState } from "react";
import { useAction } from "next-safe-action/hooks";
import { Button } from "@/components/ui/button";
import { toastError } from "@/components/Toast";
import { useAccount } from "@/providers/EmailAccountProvider";
import { getActionErrorMessage } from "@/utils/error";
import { prefixPath } from "@/utils/path";
import { saveOutputFromChatAction } from "@/utils/actions/outputs";

/** The Save button under a finished assistant reply, flipping to "Saved · Open" once stored. */
export function SaveReplyButton({ messageId }: { messageId: string }) {
  const { t } = useLingui();
  const { emailAccountId } = useAccount();
  const [savedHref, setSavedHref] = useState<string | null>(null);

  const { execute, isExecuting } = useAction(
    saveOutputFromChatAction.bind(null, emailAccountId),
    {
      onSuccess: ({ data }) => {
        if (data)
          setSavedHref(prefixPath(emailAccountId, `/outputs/${data.id}`));
      },
      onError: (error) => {
        toastError({
          title: t`Couldn't save this answer`,
          description: getActionErrorMessage(error.error),
        });
      },
    },
  );

  if (savedHref) {
    return (
      <div className="flex items-center gap-2 text-muted-foreground text-xs max-[820px]:flex-col max-[820px]:items-stretch">
        <span>
          <Trans>Saved</Trans>
        </span>
        <Link
          href={savedHref}
          className="inline-flex items-center underline underline-offset-2 max-[820px]:min-h-11 max-[820px]:w-full max-[820px]:justify-center max-[820px]:rounded-full max-[820px]:border max-[820px]:no-underline"
        >
          <Trans>Open</Trans>
        </Link>
      </div>
    );
  }

  return (
    <Button
      variant="outline"
      size="xs-2"
      className="rounded-full max-[820px]:min-h-11 max-[820px]:w-full"
      loading={isExecuting}
      disabled={isExecuting}
      onClick={() => execute({ messageId })}
    >
      <Trans>Save</Trans>
    </Button>
  );
}

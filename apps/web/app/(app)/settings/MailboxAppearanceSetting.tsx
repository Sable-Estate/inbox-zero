"use client";

import { useState } from "react";
import { Trans, useLingui } from "@lingui/react/macro";
import { useAction } from "next-safe-action/hooks";
import { CheckIcon } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { toastError, toastSuccess } from "@/components/Toast";
import { updateMailboxAppearanceAction } from "@/utils/actions/all-accounts";
import { getActionErrorMessage } from "@/utils/error";
import { useSWRConfig } from "swr";
import { EMAIL_ACCOUNTS_KEY } from "@/utils/fetch-email-accounts";
import {
  MAILBOX_COLORS,
  MAILBOX_NAME_MAX_LENGTH,
  getMailboxDisplays,
} from "@/utils/mailbox/mailbox-display";

/** The name and colour a mailbox has in the list and the pickers. */
export function MailboxAppearanceSetting({
  emailAccountId,
  email,
  mailboxName,
  mailboxColor,
}: {
  emailAccountId: string;
  email: string;
  mailboxName: string | null;
  mailboxColor: string | null;
}) {
  const { t } = useLingui();
  const { mutate } = useSWRConfig();
  const [name, setName] = useState(mailboxName ?? "");
  const [color, setColor] = useState(
    getMailboxDisplays([{ id: emailAccountId, email, mailboxColor }])[0].color
      .id,
  );
  const { execute, isExecuting } = useAction(updateMailboxAppearanceAction, {
    onSuccess: () => {
      toastSuccess({ description: t`Mailbox saved` });
      mutate(EMAIL_ACCOUNTS_KEY);
    },
    onError: ({ error }) =>
      toastError({ description: getActionErrorMessage(error) }),
  });

  return (
    <form
      className="space-y-3 border-t px-4 py-3"
      onSubmit={(event) => {
        event.preventDefault();
        execute({
          emailAccountId,
          mailboxName: name.trim() || null,
          mailboxColor: color as (typeof MAILBOX_COLORS)[number]["id"],
        });
      }}
    >
      <div className="text-sm font-medium">
        <Trans>Name and colour in lists</Trans>
      </div>
      <Input
        aria-label={t`Mailbox name`}
        maxLength={MAILBOX_NAME_MAX_LENGTH}
        onChange={(event) => setName(event.target.value)}
        placeholder={email.split("@")[0]}
        value={name}
      />
      <div className="flex flex-wrap gap-2" role="radiogroup">
        {MAILBOX_COLORS.map((option) => (
          <button
            aria-checked={color === option.id}
            aria-label={option.id}
            className="flex size-6 items-center justify-center rounded-md text-white"
            key={option.id}
            onClick={() => setColor(option.id)}
            role="radio"
            style={{ backgroundColor: option.value }}
            type="button"
          >
            {color === option.id ? <CheckIcon className="size-3.5" /> : null}
          </button>
        ))}
      </div>
      <Button disabled={isExecuting} size="sm" type="submit">
        <Trans>Save</Trans>
      </Button>
    </form>
  );
}

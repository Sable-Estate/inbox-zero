"use client";

import { Trans, useLingui } from "@lingui/react/macro";
import { LinkedinIcon } from "@/components/BrandIcons";
import { useAction } from "next-safe-action/hooks";
import { useState } from "react";
import useSWR from "swr";
import type { ContactLinkedinResponse } from "@/app/api/user/contacts/linkedin/route";
import { Button } from "@/components/ui/button";
import { toastError, toastUndo } from "@/components/Toast";
import { useAccount } from "@/providers/EmailAccountProvider";
import {
  refuseContactLinkedinAction,
  setContactLinkedinAction,
} from "@/utils/actions/contact-linkedin";
import { normalizeLinkedinUrl } from "@/utils/engine/address-books/linkedin";
import { getActionErrorMessage } from "@/utils/error";
import { getAccountScopedKey } from "@/utils/swr";

export function useContactLinkedin(addresses: string[]) {
  const { emailAccountId } = useAccount();
  const unique = [...new Set(addresses.map((a) => a.trim().toLowerCase()))]
    .filter(Boolean)
    .slice(0, 10);
  const query = unique.map((a) => `address=${encodeURIComponent(a)}`).join("&");
  return useSWR<ContactLinkedinResponse>(
    unique.length
      ? getAccountScopedKey(
          `/api/user/contacts/linkedin?${query}`,
          emailAccountId,
        )
      : null,
    { revalidateOnFocus: false, shouldRetryOnError: false },
  );
}

type Lookup = ContactLinkedinResponse["contacts"][string];

// Beside a person in the details of an opened email: their LinkedIn address,
// when there is one, and the ways to put it right.
export function ContactLinkedin({
  address,
  name,
  lookup,
  onChanged,
}: {
  address: string;
  name: string;
  lookup: Lookup | undefined;
  onChanged: (next: Lookup["linkedin"]) => void;
}) {
  const { t } = useLingui();
  const { emailAccountId } = useAccount();
  const [editing, setEditing] = useState(false);
  const [value, setValue] = useState("");
  const [problem, setProblem] = useState<string | null>(null);

  const set = useAction(setContactLinkedinAction.bind(null, emailAccountId), {
    onSuccess: ({ data }) => {
      if (data) onChanged({ url: data.url, from: "hand" });
      setEditing(false);
      setProblem(null);
    },
    onError: ({ error }) => setProblem(getActionErrorMessage(error)),
  });
  const refuse = useAction(
    refuseContactLinkedinAction.bind(null, emailAccountId),
    {
      onError: ({ error }) => {
        toastError({ description: getActionErrorMessage(error) });
      },
    },
  );

  if (!lookup) return null;
  // Only an address of the one form is ever made a link.
  const current =
    lookup.linkedin &&
    normalizeLinkedinUrl(lookup.linkedin.url) === lookup.linkedin.url
      ? lookup.linkedin
      : null;

  const notThisPerson = () => {
    if (!current) return;
    const { url } = current;
    // Gone at once; Undo lifts the refusal again.
    onChanged(null);
    refuse.execute({ contactId: lookup.contactId, url });
    toastUndo({
      message: t`LinkedIn profile removed from ${name}`,
      onUndo: async () => {
        onChanged({ url, from: "hand" });
        await setContactLinkedinAction(emailAccountId, {
          contactId: lookup.contactId,
          url,
        });
      },
    });
  };

  const save = () => {
    // Said so at once, before anything is sent.
    if (!normalizeLinkedinUrl(value)) {
      setProblem(t`That is not a LinkedIn profile address.`);
      return;
    }
    set.execute({ contactId: lookup.contactId, url: value });
  };

  return (
    <span className="ml-1 inline-flex flex-wrap items-center gap-1 align-middle">
      {current && (
        <a
          aria-label={t`LinkedIn profile of ${name}`}
          className="inline-flex text-muted-foreground hover:text-foreground"
          href={current.url}
          rel="noopener noreferrer"
          target="_blank"
        >
          <LinkedinIcon className="size-3.5" />
        </a>
      )}
      {current && (
        <Button
          className="h-auto px-1 py-0 text-xs"
          onClick={notThisPerson}
          type="button"
          variant="link"
        >
          <Trans>Not this person</Trans>
        </Button>
      )}
      {!editing && (
        <Button
          aria-label={
            current
              ? t`Change LinkedIn of ${address}`
              : t`Add LinkedIn to ${address}`
          }
          className="h-auto px-1 py-0 text-xs"
          onClick={() => {
            setValue(current?.url ?? "");
            setProblem(null);
            setEditing(true);
          }}
          type="button"
          variant="link"
        >
          {current ? <Trans>Change</Trans> : <Trans>Add LinkedIn</Trans>}
        </Button>
      )}
      {editing && (
        <span className="inline-flex flex-wrap items-center gap-1">
          <input
            aria-label={t`LinkedIn profile address of ${address}`}
            className="h-6 w-56 rounded border bg-background px-1 text-xs"
            onChange={(event) => {
              setValue(event.target.value);
              setProblem(null);
            }}
            onKeyDown={(event) => {
              if (event.key === "Enter") save();
              if (event.key === "Escape") setEditing(false);
            }}
            value={value}
          />
          <Button
            className="h-auto px-1 py-0 text-xs"
            loading={set.isExecuting}
            onClick={save}
            type="button"
            variant="link"
          >
            <Trans>Save</Trans>
          </Button>
          <Button
            className="h-auto px-1 py-0 text-xs"
            onClick={() => setEditing(false)}
            type="button"
            variant="link"
          >
            <Trans>Cancel</Trans>
          </Button>
          {problem && (
            <span className="text-destructive text-xs" role="alert">
              {problem}
            </span>
          )}
        </span>
      )}
    </span>
  );
}

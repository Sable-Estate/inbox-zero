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
  undoContactDecisionAction,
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
  onSettled,
}: {
  address: string;
  name: string;
  lookup: Lookup | undefined;
  onChanged: (next: Lookup["linkedin"]) => void;
  // After the engine took a change or its undo: the contact is read again, as
  // it may now offer its next best link.
  onSettled?: () => void;
}) {
  const { t } = useLingui();
  const { emailAccountId } = useAccount();
  const [editing, setEditing] = useState(false);
  const [value, setValue] = useState("");
  const [problem, setProblem] = useState<string | null>(null);

  const set = useAction(setContactLinkedinAction.bind(null, emailAccountId), {
    onSuccess: ({ data }) => {
      if (data) {
        const before = lookup?.linkedin ?? null;
        onChanged({ url: data.url, from: "hand" });
        if (data.decisionId) undoable({ decisionId: data.decisionId, before });
      }
      setEditing(false);
      setProblem(null);
      onSettled?.();
    },
    onError: ({ error }) => setProblem(getActionErrorMessage(error)),
  });
  const { executeAsync: refuse } = useAction(
    refuseContactLinkedinAction.bind(null, emailAccountId),
  );

  if (!lookup) return null;
  // Only an address of the one form is ever made a link.
  const current =
    lookup.linkedin &&
    normalizeLinkedinUrl(lookup.linkedin.url) === lookup.linkedin.url
      ? lookup.linkedin
      : null;

  // Undo of all three changes goes by the decision's id: the engine puts back
  // exactly what it had, so a link it found does not look chosen by hand.
  const undoable = ({
    decisionId,
    before,
  }: {
    decisionId: string;
    before: Lookup["linkedin"];
  }) =>
    toastUndo({
      message: t`LinkedIn profile saved for ${name}`,
      onUndo: async () => {
        let result: Awaited<ReturnType<typeof undoContactDecisionAction>>;
        try {
          result = await undoContactDecisionAction(emailAccountId, {
            decisionId,
          });
        } catch {
          toastError({ description: getActionErrorMessage({}) });
          return;
        }
        if (isFailure(result)) {
          toastError({ description: getActionErrorMessage(result ?? {}) });
          return;
        }
        onChanged(before);
        onSettled?.();
      },
    });

  const notThisPerson = () => {
    if (!current) return;
    const before = lookup.linkedin;
    const { url } = current;
    // Gone at once; put back if the engine did not take the refusal.
    onChanged(null);
    const refused = refuse({ contactId: lookup.contactId, url }).then(
      (result) => {
        const decisionId = result?.data?.decisionId;
        if (!isFailure(result) && decisionId) {
          onSettled?.();
          return decisionId;
        }
        onChanged(before);
        toastError({ description: getActionErrorMessage(result ?? {}) });
        return null;
      },
      () => {
        onChanged(before);
        toastError({ description: getActionErrorMessage({}) });
        return null;
      },
    );
    toastUndo({
      message: t`LinkedIn profile removed from ${name}`,
      onUndo: async () => {
        // A refusal that failed was already put back; there is nothing to lift.
        const decisionId = await refused;
        if (!decisionId) return;
        let result: Awaited<ReturnType<typeof undoContactDecisionAction>>;
        try {
          result = await undoContactDecisionAction(emailAccountId, {
            decisionId,
          });
        } catch {
          toastError({ description: getActionErrorMessage({}) });
          return;
        }
        if (isFailure(result)) {
          toastError({ description: getActionErrorMessage(result ?? {}) });
          return;
        }
        onChanged(before);
        onSettled?.();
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

function isFailure(
  result: { serverError?: string; validationErrors?: unknown } | undefined,
) {
  return !result || !!result.serverError || !!result.validationErrors;
}

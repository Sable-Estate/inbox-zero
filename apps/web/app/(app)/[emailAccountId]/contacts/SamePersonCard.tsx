"use client";

import { useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { useSWRConfig } from "swr";
import { Trans, useLingui } from "@lingui/react/macro";
import type { PersonView } from "@/utils/people/person";
import { Button } from "@/components/ui/button";
import { toastError, toastUndo } from "@/components/Toast";
import { useAccount } from "@/providers/EmailAccountProvider";
import { undoContactDecisionAction } from "@/utils/actions/contact-linkedin";
import { decideSamePersonAction } from "@/utils/actions/people";
import { getActionErrorMessage } from "@/utils/error";
import { prefixPath } from "@/utils/path";
import { cn } from "@/utils";
import { refreshPeople } from "./use-paged";

type Answer = "accept" | "refuse";

// One quiet question under the details. Yes or No is one click, at once, with
// Undo; the next question comes after the answer.
export function SamePersonCard({
  contactId,
  suggestion,
  isPhone,
}: {
  contactId: string;
  suggestion: NonNullable<PersonView["samePerson"]>;
  isPhone: boolean;
}) {
  const { t } = useLingui();
  const router = useRouter();
  const { mutate } = useSWRConfig();
  const { emailAccountId } = useAccount();
  const asked = `${contactId}|${suggestion.contactId}`;
  const [answered, setAnswered] = useState<string | null>(null);
  const busy = useRef(false);

  const decide = async (action: Answer) => {
    if (busy.current) return;
    busy.current = true;
    setAnswered(asked);
    const before = contactId;
    let result: Awaited<ReturnType<typeof decideSamePersonAction>> | undefined;
    try {
      result = await decideSamePersonAction(emailAccountId, {
        action,
        contactId,
        otherId: suggestion.contactId,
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
      setAnswered(null);
      busy.current = false;
      return;
    }
    toastUndo({
      message: action === "accept" ? t`Now one person` : t`Kept as two people`,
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
        setAnswered(null);
        // The page may have moved to the other person's id (and this card been
        // built again since): go back only while still on that page.
        const home = prefixPath(
          emailAccountId,
          `/contacts/${encodeURIComponent(before)}`,
        );
        const moved = prefixPath(
          emailAccountId,
          `/contacts/${encodeURIComponent(suggestion.contactId)}`,
        );
        if (window.location.pathname === moved) router.replace(home);
        await refreshPeople(mutate);
      },
    });
    busy.current = false;
    await refreshPeople(mutate);
  };

  if (answered === asked) return null;
  const name = suggestion.name ?? suggestion.address;
  return (
    <section
      aria-label={t`Is this the same person?`}
      className="mt-3 rounded-md border border-dotted border-muted-foreground/50 px-3 py-2 text-sm"
    >
      <h3 className="font-medium">
        <Trans>Is this the same person?</Trans>
      </h3>
      <p className="mt-0.5 break-all text-muted-foreground">
        {suggestion.name ? `${name} · ${suggestion.address}` : name}
      </p>
      <div className="mt-2 flex flex-wrap gap-2">
        <Button
          size="sm"
          onClick={() => decide("accept")}
          className={cn(isPhone && "min-h-[44px]")}
        >
          <Trans>Yes, same person</Trans>
        </Button>
        <Button
          size="sm"
          variant="outline"
          onClick={() => decide("refuse")}
          className={cn(isPhone && "min-h-[44px]")}
        >
          <Trans>No</Trans>
        </Button>
      </div>
    </section>
  );
}

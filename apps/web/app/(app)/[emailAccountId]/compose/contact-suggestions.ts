import { useEffect, useState } from "react";
import type {
  ContactSuggestion,
  ContactSuggestionQuery,
} from "@inboxzero/mail-core/queries";
import { useOptionalMailClient } from "@inboxzero/mail-react/MailEngineProvider";
import { getActiveMailClient } from "@/utils/mail-engine/active-client";
import useSWR from "swr";
import { env } from "@/env";
import type { ContactsResponse } from "@/app/api/user/contacts/route";
import type { EngineContactsResponse } from "@/app/api/user/contacts/engine/route";

type ComposeContact = ContactsResponse["contacts"][number];

// The local mail's suggestions first, then the contacts of the engine, then
// today's live search; no address twice.
export function mergeContactSuggestions(
  local: ContactSuggestion[],
  engine: ComposeContact[],
  api: ComposeContact[],
  selectedAddresses: Set<string>,
): ComposeContact[] {
  const seen = new Set(
    [...selectedAddresses].map((address) => address.toLowerCase()),
  );
  const results: ComposeContact[] = [];
  for (const contact of [...local.slice(0, 6), ...engine, ...api]) {
    const email = contact.emailAddress.toLowerCase();
    if (seen.has(email)) continue;
    seen.add(email);
    results.push(contact);
    if (results.length === 8) break;
  }
  return results;
}

export function useLocalContactSuggestions({
  emailAccountId,
  ownAddresses,
  selectedAddresses,
  query,
  active,
}: {
  emailAccountId: string;
  ownAddresses: string[];
  selectedAddresses: Set<string>;
  query: string;
  active: boolean;
}) {
  const client = useOptionalMailClient() ?? getActiveMailClient();
  const requestKey =
    active && query
      ? JSON.stringify({
          accountId: emailAccountId,
          ownAddresses,
          excludeEmails: [...selectedAddresses],
          query,
        } satisfies ContactSuggestionQuery)
      : null;
  const [result, setResult] = useState<{
    requestKey: string;
    contacts: ContactSuggestion[];
  } | null>(null);
  useEffect(() => {
    if (!requestKey || !client?.queryContactSuggestions) return;
    let cancelled = false;
    client
      .queryContactSuggestions(JSON.parse(requestKey) as ContactSuggestionQuery)
      .then((contacts) => {
        if (!cancelled) setResult({ requestKey, contacts });
      })
      .catch(() => {
        if (!cancelled) setResult({ requestKey, contacts: [] });
      });
    return () => {
      cancelled = true;
    };
  }, [client, requestKey]);
  return result?.requestKey === requestKey ? (result?.contacts ?? []) : [];
}

// Contacts the engine knows: people written to, then address books. They
// arrive when they arrive; typing never waits for them.
export function useEngineContacts({
  emailAccountId,
  query,
  active,
}: {
  emailAccountId: string;
  query: string;
  active: boolean;
}): ComposeContact[] {
  const { data } = useSWR<EngineContactsResponse>(
    active && query && env.NEXT_PUBLIC_CONTACTS_ENABLED
      ? [
          `/api/user/contacts/engine?query=${encodeURIComponent(query)}`,
          emailAccountId,
        ]
      : null,
    { dedupingInterval: 60 * 1000, keepPreviousData: false },
  );
  return data?.contacts ?? [];
}

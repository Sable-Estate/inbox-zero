"use client";

import { useEffect, useMemo, useState } from "react";
import { useOptionalMailClient } from "@inboxzero/mail-react/MailEngineProvider";
import type { MailPredicate } from "@inboxzero/mail-core/queries";

export type PickerCountRequest = {
  id: string;
  accountIds: string[];
  predicate: MailPredicate;
};

/**
 * Counts for the pickers from the mail client's own store, observed only while
 * `enabled`. A request with no answer yet has no entry, so it shows nothing
 * rather than 0.
 */
export function usePickerCounts({
  requests,
  enabled,
}: {
  requests: PickerCountRequest[];
  enabled: boolean;
}) {
  const client = useOptionalMailClient();
  const requestsKey = JSON.stringify(requests);
  // biome-ignore lint/correctness/useExhaustiveDependencies: the key stands for the requests
  const stableRequests = useMemo(() => requests, [requestsKey]);
  const [counts, setCounts] = useState(
    new Map<string, { unread: number; total: number }>(),
  );

  useEffect(() => {
    if (!client || !enabled || stableRequests.length === 0) {
      setCounts((current) => (current.size === 0 ? current : new Map()));
      return;
    }
    const groups = new Map<string, PickerCountRequest[]>();
    for (const request of stableRequests) {
      const key = request.accountIds.join("\0");
      groups.set(key, [...(groups.get(key) ?? []), request]);
    }
    const handles = [...groups.values()].map((group) => ({
      group,
      handle: client.observeMailboxCounts({
        accountIds: group[0].accountIds,
        targets: group.map(({ id, predicate }) => ({ id, predicate })),
      }),
    }));
    const apply = () => {
      const next = new Map<string, { unread: number; total: number }>();
      for (const { handle } of handles) {
        for (const count of handle.getSnapshot().data?.counts ?? []) {
          next.set(count.id, {
            unread: count.unreadConversations,
            total: count.matchingConversations,
          });
        }
      }
      setCounts(next);
    };
    const unsubscribes = handles.map(({ handle }) => handle.subscribe(apply));
    apply();
    return () => {
      for (const unsubscribe of unsubscribes) unsubscribe();
      for (const { handle } of handles) handle.close();
    };
  }, [client, enabled, stableRequests]);

  return counts;
}

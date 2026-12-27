"use client";

import { useMemo } from "react";
import type { MailPredicate } from "@inboxzero/mail-core/queries";
import useSWR from "swr";
import { useSWRConfig } from "swr";
import { useServerFolderThreads } from "@/app/(app)/[emailAccountId]/mail/use-server-folder-threads";
import { useEngineMailThreads } from "@/app/(app)/[emailAccountId]/mail/use-engine-mail-threads";
import type { LabelsResponse } from "@/app/api/labels/route";
import type { EmailLabels } from "@/providers/email-label-types";
import type { CombinedListThread } from "@/utils/threads/load-combined";
import { mailTypeToThreadsQuery } from "@/utils/split-inbox/split-query";
import { tagMessagePredicate } from "@/utils/mail-engine/threads-query";
import type { ThreadsQuery } from "@/utils/threads/validation";

const EMPTY_LABELS_BY_ACCOUNT: Record<string, EmailLabels> = {};
const MAX_MAIL_PREDICATE_CHILDREN = 32;

export function useCombinedMailThreads({
  accounts,
  emailAccountId,
  enabled,
  folder,
  isUnread,
  labelNames,
  searchQuery,
  tagMessageIds,
}: {
  accounts: CombinedListThread["account"][];
  emailAccountId: string;
  enabled: boolean;
  /** A folder of the picker (sent, draft, archive, snoozed, ...); inbox when absent. */
  folder?: string | null;
  isUnread: boolean;
  labelNames?: string[];
  searchQuery?: string;
  /** The emails that carry the chosen tag; the list shows their conversations. */
  tagMessageIds?: string[];
}) {
  const accountIds = useMemo(
    () => accounts.map((account) => account.id),
    [accounts],
  );
  const accountsById = useMemo(
    () => Object.fromEntries(accounts.map((account) => [account.id, account])),
    [accounts],
  );
  const labelsByAccount = useLabelsByAccount(enabled ? accountIds : []);
  const predicate = useMemo(
    () =>
      labelNames?.length
        ? labelNamesToAccountScopedPredicate({
            accountIds,
            labelsByAccount,
            labelNames,
          })
        : undefined,
    [accountIds, labelNames, labelsByAccount],
  );
  const query = useMemo<ThreadsQuery>(() => {
    const tag = tagMessageIds ? { tagMessageIds } : {};
    if (searchQuery) return { q: searchQuery, ...tag };
    if (folder && folder !== "inbox")
      return { ...mailTypeToThreadsQuery(folder), ...tag };
    if (labelNames?.length) {
      return { type: "inbox", ...tag };
    }
    if (isUnread) return { type: "unread", ...tag };
    return { type: "inbox", ...tag };
  }, [folder, isUnread, labelNames, searchQuery, tagMessageIds]);
  const serverFolder =
    !searchQuery && (folder === "trash" || folder === "spam")
      ? folder
      : undefined;
  const folderState = useServerFolderThreads({
    accountIds,
    accounts: accountsById,
    folder: serverFolder ?? "trash",
    enabled: enabled && Boolean(serverFolder),
    tagMessageIds,
  });
  const engineState = useEngineMailThreads({
    emailAccountId,
    accountIds: accountIds.length ? accountIds : [emailAccountId],
    accounts: accountsById,
    query,
    predicate:
      searchQuery || isFolder(folder)
        ? undefined
        : withTagFilter(predicate, tagMessageIds),
    enabled: enabled && !serverFolder,
  });
  const state = serverFolder
    ? { ...engineState, ...folderState, isSyncing: false }
    : {
        ...engineState,
        removeRows: undefined,
        restoreRows: undefined,
        listProblem: undefined,
      };
  return {
    ...state,
    labelsByAccount,
  };
}

function isFolder(folder: string | null | undefined) {
  return Boolean(folder) && folder !== "inbox";
}

function useLabelsByAccount(accountIds: string[]): Record<string, EmailLabels> {
  const { fetcher } = useSWRConfig();
  const accountKey = useMemo(
    () => [...accountIds].sort().join(":"),
    [accountIds],
  );
  const { data } = useSWR(
    fetcher && accountIds.length
      ? ["mail-labels-by-account", accountKey]
      : null,
    async () => {
      if (!fetcher) return {};
      const entries = await Promise.all(
        accountIds.map(async (accountId) => {
          const response = (await fetcher(["/api/labels", accountId])) as
            | LabelsResponse
            | undefined;
          return [accountId, labelsResponseToMap(response)] as const;
        }),
      );
      return Object.fromEntries(entries);
    },
    { revalidateOnFocus: false },
  );
  return data ?? EMPTY_LABELS_BY_ACCOUNT;
}

function labelsResponseToMap(
  response: LabelsResponse | undefined,
): EmailLabels {
  if (!response?.labels) return {};
  return Object.fromEntries(
    response.labels
      .filter((label) => label.type === "user")
      .map((label) => [
        label.id || "",
        {
          id: label.id || "",
          name: label.name || "",
          type: label.type || null,
          color: label.color,
          labelListVisibility: label.labelListVisibility,
          messageListVisibility: label.messageListVisibility,
        },
      ]),
  );
}

export function labelNamesToAccountScopedPredicate({
  accountIds,
  labelsByAccount,
  labelNames,
}: {
  accountIds: string[];
  labelsByAccount: Record<string, EmailLabels>;
  labelNames: string[];
}): MailPredicate {
  const wantedNames = new Set(labelNames.map((name) => name.trim()));
  const predicates: MailPredicate[] = [];
  const seen = new Set<string>();

  for (const accountId of accountIds) {
    for (const label of Object.values(labelsByAccount[accountId] ?? {})) {
      if (!label.id || !wantedNames.has(label.name.trim())) continue;
      const key = JSON.stringify([accountId, label.id]);
      if (seen.has(key)) continue;
      seen.add(key);
      predicates.push({
        kind: "membership",
        membership: "label",
        id: label.id,
        accountId,
      });
    }
  }

  return {
    kind: "all",
    predicates: [{ kind: "role", role: "inbox" }, anyPredicate(predicates)],
  };
}

function anyPredicate(predicates: MailPredicate[]): MailPredicate {
  if (predicates.length <= MAX_MAIL_PREDICATE_CHILDREN) {
    return { kind: "any", predicates };
  }
  const chunks: MailPredicate[] = [];
  for (
    let index = 0;
    index < predicates.length;
    index += MAX_MAIL_PREDICATE_CHILDREN
  ) {
    chunks.push({
      kind: "any",
      predicates: predicates.slice(index, index + MAX_MAIL_PREDICATE_CHILDREN),
    });
  }
  return { kind: "any", predicates: chunks };
}

function withTagFilter(
  predicate: MailPredicate | undefined,
  tagMessageIds: string[] | undefined,
): MailPredicate | undefined {
  if (!predicate || !tagMessageIds) return predicate;
  return {
    kind: "all",
    predicates: [predicate, tagMessagePredicate(tagMessageIds)],
  };
}

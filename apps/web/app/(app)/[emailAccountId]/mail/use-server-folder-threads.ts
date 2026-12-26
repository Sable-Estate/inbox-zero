"use client";

import { useMemo } from "react";
import { useLingui } from "@lingui/react/macro";
import useSWRInfinite from "swr/infinite";
import { useSWRConfig } from "swr";
import type { ListThread } from "@/app/(app)/[emailAccountId]/mail/types";
import type { ThreadsListResponse } from "@/app/api/threads/route";
import type { CombinedListThread } from "@/utils/threads/load-combined";
import { getThreadTimestamp } from "@/utils/threads/sort";
import { createSearchParams } from "@/utils/url";

const EMPTY_THREADS: ListThread[] = [];

type FolderPage = {
  threads: ListThread[];
  /** Mailboxes that didn't answer this page. */
  failedAccountIds: string[];
  /** The next page of each mailbox that has more; absent when all are read. */
  nextTokens: Record<string, string>;
};

/**
 * Trash and Spam are not part of the local mailbox, so these folders are read
 * from the server, one page per mailbox, newest first.
 */
export function useServerFolderThreads({
  accountIds,
  accounts,
  folder,
  enabled,
}: {
  accountIds: string[];
  accounts?: Record<string, CombinedListThread["account"]>;
  folder: "trash" | "spam";
  enabled: boolean;
}) {
  const { t } = useLingui();
  const { fetcher } = useSWRConfig();
  const accountsKey = accountIds.join(",");
  const { data, error, isLoading, isValidating, size, setSize, mutate } =
    useSWRInfinite<FolderPage>(
      (index, previous: FolderPage | null) => {
        if (!enabled || !fetcher || !accountIds.length) return null;
        if (previous && !Object.keys(previous.nextTokens).length) return null;
        return [
          "mail-server-folder",
          folder,
          accountsKey,
          index,
          JSON.stringify(previous?.nextTokens ?? {}),
        ];
      },
      async (key) => {
        const [, , , index, tokens] = key as [
          string,
          string,
          string,
          number,
          string,
        ];
        const pageTokens: Record<string, string> = JSON.parse(tokens);
        const wanted =
          index === 0 ? accountIds : accountIds.filter((id) => pageTokens[id]);
        const answers = await Promise.all(
          wanted.map(async (accountId) => {
            const query = createSearchParams({
              type: folder,
              view: "list",
              nextPageToken: pageTokens[accountId],
            });
            try {
              const response = (await fetcher?.([
                `/api/threads?${query}`,
                accountId,
              ])) as ThreadsListResponse | undefined;
              return { accountId, response };
            } catch (error) {
              return { accountId, response: undefined, error };
            }
          }),
        );
        const nextTokens: Record<string, string> = {};
        const threads: ListThread[] = [];
        const failedAccountIds: string[] = [];
        if (answers.every((answer) => !answer.response))
          throw (
            answers.find((answer) => answer.error)?.error ??
            new Error("Empty answer")
          );
        for (const { accountId, response } of answers) {
          if (!response) {
            failedAccountIds.push(accountId);
            continue;
          }
          if (response.nextPageToken)
            nextTokens[accountId] = response.nextPageToken;
          const account = accounts?.[accountId];
          for (const thread of response.threads)
            threads.push(account ? { ...thread, account } : thread);
        }
        return { threads, nextTokens, failedAccountIds };
      },
      { revalidateOnFocus: false, revalidateFirstPage: false },
    );

  const threads = useMemo(() => {
    if (!data) return EMPTY_THREADS;
    const seen = new Set<string>();
    return data
      .flatMap((page) => page.threads)
      .filter((thread) => {
        const key = `${"account" in thread ? thread.account.id : ""}:${thread.id}`;
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
      })
      .sort((a, b) => getThreadTimestamp(b) - getThreadTimestamp(a));
  }, [data]);

  const failedAccountIds = useMemo(
    () => [...new Set(data?.flatMap((page) => page.failedAccountIds))],
    [data],
  );
  const hasMore = Boolean(
    data && Object.keys(data.at(-1)?.nextTokens ?? {}).length,
  );
  return {
    threads,
    failedAccountIds,
    isLoading: enabled && isLoading,
    error: error
      ? {
          error: t`Couldn't load this folder.`,
          info: { error: error.message },
        }
      : undefined,
    hasMore,
    isLoadingMore: Boolean(data) && size > data.length,
    loadMore: () => {
      if (hasMore) setSize(size + 1);
    },
    refetch: async () => {
      await mutate();
    },
  };
}

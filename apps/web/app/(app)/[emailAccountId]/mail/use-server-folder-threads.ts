"use client";

import { useCallback, useMemo, useState } from "react";
import { useLingui } from "@lingui/react/macro";
import useSWRInfinite from "swr/infinite";
import { useSWRConfig } from "swr";
import {
  getListThreadKey,
  type ListThread,
} from "@/app/(app)/[emailAccountId]/mail/types";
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
  tagMessageIds,
}: {
  accountIds: string[];
  accounts?: Record<string, CombinedListThread["account"]>;
  folder: "trash" | "spam";
  enabled: boolean;
  /** Only mail that carries the chosen tag is listed. */
  tagMessageIds?: string[];
}) {
  const { t } = useLingui();
  const { fetcher } = useSWRConfig();
  const accountsKey = accountIds.join(",");
  // Rows acted on stay out of the list: the engine changes the mailbox, not
  // this server read. Kept per folder, so another folder starts clean.
  const viewKey = `${folder}:${accountsKey}`;
  const [removed, setRemoved] = useState<{ viewKey: string; keys: string[] }>({
    viewKey,
    keys: [],
  });
  const removeRows = useCallback(
    (keys: string[]) =>
      setRemoved((current) => ({
        viewKey,
        keys: [...(current.viewKey === viewKey ? current.keys : []), ...keys],
      })),
    [viewKey],
  );
  const restoreRows = useCallback(
    (keys: string[]) =>
      setRemoved((current) => ({
        viewKey,
        keys: current.keys.filter((key) => !keys.includes(key)),
      })),
    [viewKey],
  );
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
      { revalidateOnFocus: false },
    );

  const threads = useMemo(() => {
    if (!data) return EMPTY_THREADS;
    const seen = new Set<string>();
    const hidden = new Set(
      removed.viewKey === viewKey ? removed.keys : undefined,
    );
    const tagged = tagMessageIds ? new Set(tagMessageIds) : undefined;
    return data
      .flatMap((page) => page.threads)
      .filter((thread) => {
        const key = getListThreadKey(thread);
        if (seen.has(key) || hidden.has(key)) return false;
        seen.add(key);
        return (
          !tagged ||
          (thread.messageIds ?? thread.messages.map((m) => m.id)).some((id) =>
            tagged.has(id),
          )
        );
      })
      .sort((a, b) => getThreadTimestamp(b) - getThreadTimestamp(a));
  }, [data, removed, tagMessageIds, viewKey]);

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
    // Mailboxes not known yet, or an old answer being checked while it is empty.
    isLoading:
      enabled &&
      (accountIds.length === 0 ||
        isLoading ||
        (isValidating && threads.length === 0)),
    // Rows already loaded stay; the list says when a later page failed or
    // when the rows shown could not be renewed.
    error:
      error && !data
        ? {
            error: t`Couldn't load this folder.`,
            info: { error: error.message },
          }
        : undefined,
    listProblem: getListProblem(error, data, size),
    hasMore,
    isLoadingMore: data !== undefined && size > data.length && !error,
    loadMore: () => {
      if (hasMore) setSize(size + 1);
    },
    removeRows,
    restoreRows,
    refetch: async () => {
      await mutate();
    },
  };
}

function getListProblem(
  error: unknown,
  data: FolderPage[] | undefined,
  size: number,
): "more" | "stale" | undefined {
  if (!error || !data) return;
  return data.length < size ? "more" : "stale";
}

"use client";

import { useMemo } from "react";
import type { MailPredicate } from "@inboxzero/mail-core/queries";
import { useServerFolderThreads } from "@/app/(app)/[emailAccountId]/mail/use-server-folder-threads";
import { useEngineMailThreads } from "@/app/(app)/[emailAccountId]/mail/use-engine-mail-threads";
import { useHiddenDraftMessageIds } from "@/hooks/useHiddenDraftMessageIds";
import {
  threadsQueryToPredicate,
  withoutHiddenDrafts,
} from "@/utils/mail-engine/threads-query";
import type { ThreadsQuery } from "@/utils/threads/validation";

export function useMailThreads({
  emailAccountId,
  query,
  enabled = true,
}: {
  emailAccountId: string;
  query: ThreadsQuery;
  enabled?: boolean;
}) {
  const hiddenDraftMessageIds = useHiddenDraftMessageIds(emailAccountId);
  // A conversation stays in Drafts only through drafts that aren't hidden.
  const predicate = useMemo<MailPredicate | undefined>(
    () =>
      query.type === "draft" && hiddenDraftMessageIds.length
        ? withoutHiddenDrafts(
            threadsQueryToPredicate(query),
            hiddenDraftMessageIds,
          )
        : undefined,
    [query, hiddenDraftMessageIds],
  );
  const serverFolder = getServerFolder(query);
  const engineState = useEngineMailThreads({
    emailAccountId,
    query,
    predicate,
    enabled: enabled && !serverFolder,
  });
  const folderState = useServerFolderThreads({
    accountIds: [emailAccountId],
    folder: serverFolder ?? "trash",
    enabled: enabled && Boolean(serverFolder),
    tagMessageIds: query.tagMessageIds ?? undefined,
  });
  return serverFolder
    ? { ...engineState, ...folderState, isSyncing: false }
    : {
        ...engineState,
        removeRows: undefined,
        restoreRows: undefined,
        listProblem: undefined,
      };
}

function getServerFolder(query: ThreadsQuery) {
  if (query.q) return;
  return query.type === "trash" || query.type === "spam"
    ? query.type
    : undefined;
}

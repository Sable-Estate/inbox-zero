import { useEffect, useState } from "react";
import { useAssistantDraftMessageId } from "@/hooks/useAssistantDraftMessageId";

const PENDING_TIMEOUT_MS = 3000;

export type AssistantDraftStatus =
  | { resolved: false }
  | { resolved: true; draftMessageId: string | null };

/** Resolved to "no assistant draft" for callers with no thread to ask about. */
export const NO_ASSISTANT_DRAFT: AssistantDraftStatus = {
  resolved: true,
  draftMessageId: null,
};

/**
 * Whether the thread has a pending assistant-drafted reply, resolved to its
 * message id. Starts unresolved rather than assuming "no draft", so a caller
 * can hold every mailbox draft on the thread closed until it is known which
 * one, if any, is the assistant's. Falls back to "no assistant draft" if the
 * request errors or takes longer than three seconds to answer, counted from
 * when the thread starts asking rather than from any later render.
 *
 * A real answer from the request is always followed as it changes -- a
 * later, different draft id (the assistant drafting a new reply while the
 * thread stays open) included, and one that arrives after the fallback
 * already showed something else included too. Once a real answer has been
 * seen for this thread, a later failure or a refetch that hasn't produced
 * new data yet never erases it, so a caller never flickers back to "no
 * draft" over a transient refetch problem. Switching threads resets the
 * timer and the last known answer synchronously (during render, not in an
 * effect), so not even one render for the new thread can show a value
 * computed from the previous one.
 */
export function useAssistantDraftStatus(
  threadId: string | null,
): AssistantDraftStatus {
  const { data, error } = useAssistantDraftMessageId(threadId);
  const [prevThreadId, setPrevThreadId] = useState(threadId);
  const [timedOut, setTimedOut] = useState(false);
  const [lastGoodDraftMessageId, setLastGoodDraftMessageId] = useState<
    string | null | undefined
  >(undefined);

  if (threadId !== prevThreadId) {
    setPrevThreadId(threadId);
    setTimedOut(false);
    setLastGoodDraftMessageId(undefined);
  }

  useEffect(() => {
    if (!threadId) return;
    const timeout = setTimeout(() => setTimedOut(true), PENDING_TIMEOUT_MS);
    return () => clearTimeout(timeout);
  }, [threadId]);

  // A real, successful answer always wins and replaces any earlier one,
  // including a fallback that already applied and including an earlier
  // real answer for the same thread (a later assistant draft).
  if (data && data.draftMessageId !== lastGoodDraftMessageId) {
    setLastGoodDraftMessageId(data.draftMessageId);
    return { resolved: true, draftMessageId: data.draftMessageId };
  }
  // A real answer already seen for this thread is never erased by a later
  // failure or a refetch that hasn't produced new data yet.
  if (lastGoodDraftMessageId !== undefined) {
    return { resolved: true, draftMessageId: lastGoodDraftMessageId };
  }
  if (!threadId || error || timedOut) {
    return { resolved: true, draftMessageId: null };
  }
  return { resolved: false };
}

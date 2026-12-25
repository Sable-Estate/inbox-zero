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
 * Once resolved for a given thread, the answer is kept even if the
 * underlying request's data later changes (for example a slow answer still
 * arriving after the three-second fallback already applied), so a caller
 * that already acted on the fallback never has to react to it twice.
 */
export function useAssistantDraftStatus(
  threadId: string | null,
): AssistantDraftStatus {
  const { data, error } = useAssistantDraftMessageId(threadId);
  const [timedOut, setTimedOut] = useState(false);
  const [resolution, setResolution] = useState<{
    threadId: string | null;
    draftMessageId: string | null;
  }>();

  useEffect(() => {
    setTimedOut(false);
    if (!threadId) return;
    const timeout = setTimeout(() => setTimedOut(true), PENDING_TIMEOUT_MS);
    return () => clearTimeout(timeout);
  }, [threadId]);

  const resolutionForThisThread =
    resolution?.threadId === threadId ? resolution : undefined;
  if (resolutionForThisThread) {
    return {
      resolved: true,
      draftMessageId: resolutionForThisThread.draftMessageId,
    };
  }

  const draftMessageId = data
    ? data.draftMessageId
    : !threadId || error || timedOut
      ? null
      : undefined;
  if (draftMessageId === undefined) return { resolved: false };

  // Lock in this thread's first answer during render, the same way other
  // derived state here is adjusted in response to a prop change: the retry
  // below sees `resolutionForThisThread` set and renders the locked value.
  setResolution({ threadId, draftMessageId });
  return { resolved: true, draftMessageId };
}

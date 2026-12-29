import useSWR from "swr";
import type { AssistantDraftResponse } from "@/app/api/user/assistant-draft/route";
import { useAccount } from "@/providers/EmailAccountProvider";
import { getAccountScopedKey } from "@/utils/swr";

/** The thread's pending assistant-drafted reply, if any, resolved to its message id. */
export function useAssistantDraftMessageId(threadId: string | null) {
  const { emailAccountId } = useAccount();
  return useSWR<AssistantDraftResponse>(
    threadId
      ? getAccountScopedKey(
          `/api/user/assistant-draft?threadId=${encodeURIComponent(threadId)}`,
          emailAccountId || null,
        )
      : null,
  );
}

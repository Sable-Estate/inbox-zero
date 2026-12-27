"use client";

import { useEffect } from "react";
import useSWR from "swr";
import type { UpcomingScheduledEmailsResponse } from "@/app/api/user/scheduled-emails/route";
import { upcomingScheduledEmailsKey } from "@/hooks/useHiddenDraftMessageIds";
import {
  forgetScheduledAnswer,
  unmarkThreadAnswered,
  useAnsweredThreads,
} from "@/store/answered-threads";

const MINUTE = 60_000;
// The list may have been read just before the send was scheduled.
const GRACE_MS = MINUTE;

/**
 * An answer that was scheduled and then fails was no answer: its conversation
 * is shown again. The list is only read while such an answer is held.
 */
export function useScheduledAnswerFailures(emailAccountId: string) {
  const answered = useAnsweredThreads();
  const prefix = `${emailAccountId}:`;
  const watched = [...answered.scheduledAnswers].filter(([key]) =>
    key.startsWith(prefix),
  );
  const { data } = useSWR<UpcomingScheduledEmailsResponse>(
    watched.length ? upcomingScheduledEmailsKey(emailAccountId) : null,
    { refreshInterval: MINUTE },
  );
  useEffect(() => {
    if (!data) return;
    for (const [key, { id, since }] of watched) {
      const email = data.scheduledEmails.find((item) => item.id === id);
      if (email?.status === "FAILED" || email?.status === "BLOCKED_AUTH")
        unmarkThreadAnswered(
          emailAccountId,
          key.slice(emailAccountId.length + 1),
        );
      // Gone from the upcoming list: it was sent or cancelled.
      else if (!email && Date.now() - since > GRACE_MS)
        forgetScheduledAnswer(key);
    }
    // watched is rebuilt from the store on every render
    // biome-ignore lint/correctness/useExhaustiveDependencies: keyed by the data
  }, [data, emailAccountId, watched]);
}

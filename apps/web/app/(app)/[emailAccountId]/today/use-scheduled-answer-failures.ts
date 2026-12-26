"use client";

import { useEffect } from "react";
import useSWR from "swr";
import type { UpcomingScheduledEmailsResponse } from "@/app/api/user/scheduled-emails/route";
import { upcomingScheduledEmailsKey } from "@/hooks/useHiddenDraftMessageIds";
import {
  unmarkThreadAnswered,
  useAnsweredThreads,
} from "@/store/answered-threads";

const FIFTEEN_SECONDS = 15_000;

/**
 * An answer that was scheduled and then fails was no answer: its conversation
 * is shown again. The list is only read while such an answer is held.
 */
export function useScheduledAnswerFailures(emailAccountId: string) {
  const answered = useAnsweredThreads();
  const prefix = `${emailAccountId}:`;
  const watching = [...answered.scheduledAnswers].some((key) =>
    key.startsWith(prefix),
  );
  const { data } = useSWR<UpcomingScheduledEmailsResponse>(
    watching ? upcomingScheduledEmailsKey(emailAccountId) : null,
    { refreshInterval: FIFTEEN_SECONDS },
  );
  useEffect(() => {
    for (const email of data?.scheduledEmails ?? []) {
      if (
        email.threadId &&
        (email.status === "FAILED" || email.status === "BLOCKED_AUTH")
      )
        unmarkThreadAnswered(emailAccountId, email.threadId);
    }
  }, [data, emailAccountId]);
}

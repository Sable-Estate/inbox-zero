"use client";

import { useEffect, useMemo, useState } from "react";
import useSWR, { type SWRConfiguration } from "swr";
import { useChatReadEnabled } from "@/hooks/useFeatureFlags";
import type { GetAllThreadsResponse } from "@/app/api/threads/all/route";
import type { GetTodayMeetingsResponse } from "@/app/api/user/today/meetings/route";
import type { GetTodayMessagesResponse } from "@/app/api/user/today/messages/route";
import type { GetTodayWaitingResponse } from "@/app/api/user/today/waiting/route";
import { getDayWindow, toLocalDate } from "./today-time";

// Read again when the person comes back, at most once in five minutes, never on
// a timer: every read is a call to the mailbox provider.
const FIVE_MINUTES = 5 * 60_000;
const ONCE_IN_FIVE_MINUTES: SWRConfiguration = {
  revalidateOnFocus: true,
  revalidateOnReconnect: false,
  focusThrottleInterval: FIVE_MINUTES,
  dedupingInterval: FIVE_MINUTES,
  refreshInterval: 0,
  shouldRetryOnError: false,
};

const NEEDS_ANSWER_URL = `/api/threads/all?${new URLSearchParams({
  labelNames: "To Reply",
  limit: "5",
  spread: "2",
})}`;
const NEW_EMAILS_URL = `/api/threads/all?${new URLSearchParams({
  isUnread: "true",
  limit: "8",
  spread: "1",
})}`;

export function useNeedsAnswerEmails() {
  return useSWR<GetAllThreadsResponse>(NEEDS_ANSWER_URL, ONCE_IN_FIVE_MINUTES);
}

export function useNewEmails() {
  return useSWR<GetAllThreadsResponse>(NEW_EMAILS_URL, ONCE_IN_FIVE_MINUTES);
}

export function useWaiting() {
  return useSWR<GetTodayWaitingResponse>(
    "/api/user/today/waiting",
    ONCE_IN_FIVE_MINUTES,
  );
}

export function useUnansweredChats() {
  const enabled = useChatReadEnabled();
  return useSWR<GetTodayMessagesResponse>(
    enabled ? "/api/user/today/messages" : null,
    ONCE_IN_FIVE_MINUTES,
  );
}

export function useMeetings(now: Date) {
  const day = toLocalDate(now);
  // The window follows the device's day; it only changes when the date does.
  // biome-ignore lint/correctness/useExhaustiveDependencies: keyed by date on purpose
  const key = useMemo(() => {
    const { dayStart, windowEnd } = getDayWindow(now);
    const params = new URLSearchParams({
      start: dayStart.toISOString(),
      end: windowEnd.toISOString(),
      timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    });
    return `/api/user/today/meetings?${params}`;
  }, [day]);
  return useSWR<GetTodayMeetingsResponse>(key, ONCE_IN_FIVE_MINUTES);
}

/** The clock of the page: renewed every half minute while visible, and on return. */
export function useNowOnReturn() {
  const [now, setNow] = useState(() => new Date());
  useEffect(() => {
    const renew = () => {
      if (document.visibilityState === "visible") setNow(new Date());
    };
    window.addEventListener("focus", renew);
    document.addEventListener("visibilitychange", renew);
    // Only the clock moves: no provider is asked.
    const timer = setInterval(renew, 30_000);
    return () => {
      clearInterval(timer);
      window.removeEventListener("focus", renew);
      document.removeEventListener("visibilitychange", renew);
    };
  }, []);
  return now;
}

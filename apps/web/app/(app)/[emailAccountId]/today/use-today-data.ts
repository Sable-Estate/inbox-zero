"use client";

import { useEffect, useMemo, useState } from "react";
import useSWR, { type SWRConfiguration } from "swr";
import { useChatReadEnabled } from "@/hooks/useFeatureFlags";
import type { GetAllThreadsResponse } from "@/app/api/threads/all/route";
import type { GetTodayMeetingsResponse } from "@/app/api/user/today/meetings/route";
import type { GetTodayMessagesResponse } from "@/app/api/user/today/messages/route";
import type { GetTodayWaitingResponse } from "@/app/api/user/today/waiting/route";
import { getDayWindow, toLocalDate } from "./today-time";

// Read again when the person comes back, at most once a minute, never on a timer.
const ONCE_A_MINUTE: SWRConfiguration = {
  revalidateOnFocus: true,
  revalidateOnReconnect: false,
  focusThrottleInterval: 60_000,
  dedupingInterval: 60_000,
  refreshInterval: 0,
  shouldRetryOnError: false,
};

const NEEDS_ANSWER_URL = `/api/threads/all?${new URLSearchParams({
  labelNames: "To Reply",
  limit: "5",
})}`;
const NEW_EMAILS_URL = `/api/threads/all?${new URLSearchParams({
  isUnread: "true",
  limit: "50",
})}`;

export function useNeedsAnswerEmails() {
  return useSWR<GetAllThreadsResponse>(NEEDS_ANSWER_URL, ONCE_A_MINUTE);
}

export function useNewEmails() {
  return useSWR<GetAllThreadsResponse>(NEW_EMAILS_URL, ONCE_A_MINUTE);
}

export function useWaiting() {
  return useSWR<GetTodayWaitingResponse>(
    "/api/user/today/waiting",
    ONCE_A_MINUTE,
  );
}

export function useUnansweredChats() {
  const enabled = useChatReadEnabled();
  return useSWR<GetTodayMessagesResponse>(
    enabled ? "/api/user/today/messages" : null,
    ONCE_A_MINUTE,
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
    });
    return `/api/user/today/meetings?${params}`;
  }, [day]);
  return useSWR<GetTodayMeetingsResponse>(key, ONCE_A_MINUTE);
}

/** The clock of the page: renewed when the person comes back, never by a timer. */
export function useNowOnReturn() {
  const [now, setNow] = useState(() => new Date());
  useEffect(() => {
    const renew = () => {
      if (document.visibilityState === "visible") setNow(new Date());
    };
    window.addEventListener("focus", renew);
    document.addEventListener("visibilitychange", renew);
    return () => {
      window.removeEventListener("focus", renew);
      document.removeEventListener("visibilitychange", renew);
    };
  }, []);
  return now;
}

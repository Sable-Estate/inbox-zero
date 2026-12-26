"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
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
// "Try again" never waits longer than this, whatever the mailbox does.
const RETRY_TIMEOUT_MS = 15_000;
const ONCE_IN_FIVE_MINUTES: SWRConfiguration = {
  revalidateOnFocus: true,
  revalidateOnReconnect: false,
  focusThrottleInterval: FIVE_MINUTES,
  dedupingInterval: FIVE_MINUTES,
  refreshInterval: 0,
  shouldRetryOnError: false,
};

export const NEEDS_ANSWER_URL = `/api/threads/all?${new URLSearchParams({
  labelNames: "To Reply",
  limit: "5",
  spread: "2",
})}`;
export const NEW_EMAILS_URL = `/api/threads/all?${new URLSearchParams({
  isUnread: "true",
  limit: "8",
  spread: "1",
})}`;

export function waitingUrl() {
  const params = new URLSearchParams({
    timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
  });
  return `/api/user/today/waiting?${params}`;
}
export const CHATS_URL = "/api/user/today/messages";

export function useNeedsAnswerEmails() {
  return useSWR<GetAllThreadsResponse>(NEEDS_ANSWER_URL, ONCE_IN_FIVE_MINUTES);
}

export function useNewEmails() {
  return useSWR<GetAllThreadsResponse>(NEW_EMAILS_URL, ONCE_IN_FIVE_MINUTES);
}

export function useWaiting() {
  return useSWR<GetTodayWaitingResponse>(waitingUrl(), ONCE_IN_FIVE_MINUTES);
}

export function useUnansweredChats() {
  const enabled = useChatReadEnabled();
  return useSWR<GetTodayMessagesResponse>(
    enabled ? CHATS_URL : null,
    ONCE_IN_FIVE_MINUTES,
  );
}

export function meetingsUrl(now: Date) {
  const { dayStart, windowEnd } = getDayWindow(now);
  const params = new URLSearchParams({
    start: dayStart.toISOString(),
    end: windowEnd.toISOString(),
    timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
  });
  return `/api/user/today/meetings?${params}`;
}

export function useMeetings(now: Date) {
  const day = toLocalDate(now);
  // The window follows the device's day; it only changes when the date does.
  // biome-ignore lint/correctness/useExhaustiveDependencies: keyed by date on purpose
  const key = useMemo(() => meetingsUrl(now), [day]);
  return useSWR<GetTodayMeetingsResponse>(key, ONCE_IN_FIVE_MINUTES);
}

/**
 * Reads one mailbox (or its calendar) again and puts the answer in place of
 * what was shown for it; the others stay as they are. While a read of a
 * mailbox runs, asking again does nothing.
 */
export function useMailboxRetry<T>({
  mutate,
  url,
  merge,
}: {
  mutate: (
    updater: (current: T | undefined) => T | undefined,
    options: { revalidate: false },
  ) => unknown;
  url: string | null;
  merge: (old: T, fresh: T, emailAccountId: string) => T;
}) {
  const running = useRef(new Set<string>());
  const [busy, setBusy] = useState<string[]>([]);
  const retry = useCallback(
    async (emailAccountId: string) => {
      if (!url || running.current.has(emailAccountId)) return;
      running.current.add(emailAccountId);
      setBusy([...running.current]);
      const controller = new AbortController();
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        const joiner = url.includes("?") ? "&" : "?";
        // The page stops waiting even for a read that ignores the abort.
        const fresh = await Promise.race([
          readFresh<T>(
            `${url}${joiner}${new URLSearchParams({ emailAccountId })}`,
            controller.signal,
          ),
          new Promise<never>((_, reject) => {
            timer = setTimeout(() => {
              controller.abort();
              reject(new Error("The read took too long"));
            }, RETRY_TIMEOUT_MS);
          }),
        ]);
        if (!fresh) return;
        await mutate(
          (current) =>
            current ? merge(current, fresh, emailAccountId) : current,
          { revalidate: false },
        );
      } catch {
        // The note stays, so the person can try again.
      } finally {
        clearTimeout(timer);
        running.current.delete(emailAccountId);
        setBusy([...running.current]);
      }
    },
    [mutate, url, merge],
  );
  return { retry, busy };
}

async function readFresh<T>(url: string, signal: AbortSignal) {
  const response = await fetch(url, { signal });
  if (!response.ok) return null;
  return (await response.json()) as T;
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

import {
  extractErrorInfo as googleErrorInfo,
  isRetryableError as isGoogleRetryable,
} from "@/utils/gmail/retry";
import {
  extractErrorInfo as microsoftErrorInfo,
  isRetryableError as isMicrosoftRetryable,
} from "@/utils/outlook/retry";
import { getRetryAfterHeaderFromError } from "@/utils/retry/get-retry-after-header";

const MINUTE_MS = 60 * 1000;
export const REQUEST_TIMEOUT_MS = 30 * 1000;

// One request, bounded to 30 seconds, with no automatic retry.
export async function withRequestTimeout<T>(
  run: () => Promise<T>,
  ms = REQUEST_TIMEOUT_MS,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      run(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error("Calendar request timed out")),
          ms,
        );
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export type CalendarFailure =
  | { kind: "rate-limit"; retryAfterMs: number }
  | { kind: "gone" }
  | { kind: "error" };

// 429 (or Google's 403 with a rate-limit reason) waits as long as the answer
// says, at least a minute, and is not a failure. 404/410 means the calendar is
// gone and counts as empty. Anything else is a failure.
export function classifyCalendarError(
  error: unknown,
  provider: "google" | "microsoft",
): CalendarFailure {
  const info =
    provider === "google" ? googleErrorInfo(error) : microsoftErrorInfo(error);
  if (info.status === 404 || info.status === 410) return { kind: "gone" };
  const rateLimit =
    provider === "google"
      ? isGoogleRetryable(info).isRateLimit
      : isMicrosoftRetryable(info).isRateLimit;
  if (rateLimit) {
    return {
      kind: "rate-limit",
      retryAfterMs: Math.max(
        retryAfterMs(getRetryAfterHeaderFromError(error)),
        MINUTE_MS,
      ),
    };
  }
  return { kind: "error" };
}

function retryAfterMs(header: string | undefined): number {
  if (!header) return 0;
  const seconds = Number(header);
  if (Number.isFinite(seconds)) return seconds * 1000;
  const at = Date.parse(header);
  return Number.isNaN(at) ? 0 : at - Date.now();
}

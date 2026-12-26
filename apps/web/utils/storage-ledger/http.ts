import { StorageSyncHttpError } from "@/utils/storage-ledger/types";

const MAX_TRIES = 4;
const MAX_WAIT_MS = 60_000;
const RATE_LIMIT_REASONS = new Set([
  "rateLimitExceeded",
  "userRateLimitExceeded",
  "dailyLimitExceeded",
  "sharingRateLimitExceeded",
]);

export async function getJsonWithBackoff<T>({
  url,
  token,
  fetchFn,
  sleep = defaultSleep,
  body,
}: {
  url: string;
  token: string;
  fetchFn: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  /** When set the request is a JSON POST (Dropbox's RPC endpoints). */
  body?: unknown;
}): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    const response = await fetchFn(url, {
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: "application/json",
        ...(body !== undefined && { "Content-Type": "application/json" }),
      },
      ...(body !== undefined && { method: "POST", body: JSON.stringify(body) }),
    });
    if (response.ok) return (await response.json()) as T;

    const text = await response.text().catch(() => "");
    const reason = readErrorReason(text);
    // Google also sends its rate limits as 403.
    const retryable =
      response.status === 429 ||
      response.status === 503 ||
      (response.status === 403 && RATE_LIMIT_REASONS.has(reason));
    if (retryable && attempt < MAX_TRIES) {
      await sleep(retryDelayMs(response.headers.get("retry-after"), attempt));
      continue;
    }
    throw new StorageSyncHttpError(
      response.status,
      `Storage sync request failed (${response.status})`,
      text.slice(0, 300),
      reason,
    );
  }
}

function retryDelayMs(header: string | null, attempt: number) {
  const seconds = Number(header);
  const wait =
    Number.isFinite(seconds) && seconds > 0
      ? seconds * 1000
      : 1000 * 2 ** attempt;
  return Math.min(wait, MAX_WAIT_MS);
}

function defaultSleep(ms: number) {
  return new Promise<void>((resolve) => setTimeout(resolve, ms));
}

// Read from the whole body: the stored detail is cut at 300 characters.
function readErrorReason(text: string) {
  try {
    const parsed = JSON.parse(text) as {
      error?: { errors?: { reason?: unknown }[]; status?: unknown };
    };
    const reason = parsed.error?.errors?.[0]?.reason;
    return typeof reason === "string" ? reason : "";
  } catch {
    return "";
  }
}

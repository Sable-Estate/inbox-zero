import { StorageSyncHttpError } from "@/utils/storage-ledger/types";

const MAX_TRIES = 4;
const MAX_WAIT_MS = 60_000;

export async function getJsonWithBackoff<T>({
  url,
  token,
  fetchFn,
  sleep = defaultSleep,
}: {
  url: string;
  token: string;
  fetchFn: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
}): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    const response = await fetchFn(url, {
      headers: { Authorization: `Bearer ${token}`, Accept: "application/json" },
    });
    if (response.ok) return (await response.json()) as T;

    const retryable = response.status === 429 || response.status === 503;
    if (retryable && attempt < MAX_TRIES) {
      await sleep(retryDelayMs(response.headers.get("retry-after"), attempt));
      continue;
    }
    throw new StorageSyncHttpError(
      response.status,
      `Storage sync request failed (${response.status})`,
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

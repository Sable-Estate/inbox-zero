import type { Logger } from "@/utils/logger";
import {
  CHAT_READ_MAX_ATTEMPTS,
  SLACK_RATE_LIMIT_FALLBACK_SECONDS,
} from "./constants";

export type ChatReadPage<T> = { items: T[]; nextCursor: string | null };

/** The provider told us to slow down, and said for how long. */
export class ChatReadRateLimited extends Error {
  readonly retryAfterSeconds: number;

  constructor(retryAfterSeconds: number) {
    super(`rate_limited:${retryAfterSeconds}`);
    this.name = "ChatReadRateLimited";
    this.retryAfterSeconds = retryAfterSeconds;
  }
}

/**
 * One page exhausted its attempts. The caller records it against the
 * conversation and moves on, so one hot channel cannot stall the whole pass.
 */
export class ChatReadPageFailed extends Error {
  readonly label: string;
  readonly attempts: number;

  constructor(label: string, attempts: number, cause?: unknown) {
    super(`${label} failed after ${attempts} attempts`);
    this.label = label;
    this.attempts = attempts;
    this.name = "ChatReadPageFailed";
    this.cause = cause;
  }
}

/** The run's time is up: this wait would end after its deadline, so the read stops here. */
export class ChatReadDeadline extends Error {
  constructor() {
    super("chat_read_deadline");
    this.name = "ChatReadDeadline";
  }
}

export type BackoffOptions = {
  label: string;
  logger?: Logger;
  maxAttempts?: number;
  /** Injectable so tests never actually wait. */
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
};

const defaultSleep = (ms: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Reads `Retry-After` (seconds or an HTTP date) into a wait in seconds. */
export function retryAfterSeconds(headerValue: string | null): number {
  if (!headerValue) return SLACK_RATE_LIMIT_FALLBACK_SECONDS;
  const seconds = Number.parseFloat(headerValue);
  if (Number.isFinite(seconds)) return Math.max(1, Math.ceil(seconds));
  const date = Date.parse(headerValue);
  if (Number.isNaN(date)) return SLACK_RATE_LIMIT_FALLBACK_SECONDS;
  return Math.max(1, Math.ceil((date - Date.now()) / 1000));
}

/**
 * Runs `attempt` until it succeeds, waiting out `ChatReadRateLimited` and
 * transient 5xx-shaped failures with exponential backoff. Honours the provider's
 * own `retryAfterSeconds` when it gives one, so a 1 request/min workspace pages
 * at 1 request/min instead of hammering it.
 */
export async function callWithBackoff<T>(
  attempt: (context: { attempt: number }) => Promise<T>,
  options: BackoffOptions,
): Promise<T> {
  const maxAttempts = options.maxAttempts ?? CHAT_READ_MAX_ATTEMPTS;
  const sleep = options.sleep ?? defaultSleep;
  let lastError: unknown;

  for (let round = 1; round <= maxAttempts; round++) {
    try {
      return await attempt({ attempt: round });
    } catch (error) {
      lastError = error;
      const isRateLimited = error instanceof ChatReadRateLimited;
      if (!isRateLimited && !isTransient(error)) throw error;
      if (round === maxAttempts) break;

      const waitSeconds = isRateLimited
        ? error.retryAfterSeconds
        : Math.min(32, 2 ** (round - 1));
      options.logger?.warn("Chat read request backed off", {
        label: options.label,
        attempt: round,
        waitSeconds,
        rateLimited: isRateLimited,
      });
      await sleep(waitSeconds * 1000);
    }
  }

  throw new ChatReadPageFailed(options.label, maxAttempts, lastError);
}

/** Walks a cursor-paged endpoint to the end, or until `stopAfter` items. */
export async function drainPages<T>(
  fetchPage: (cursor: string | null) => Promise<ChatReadPage<T>>,
  options: BackoffOptions & { stopAfter?: number },
): Promise<T[]> {
  const items: T[] = [];
  let cursor: string | null = null;

  for (;;) {
    const page = await callWithBackoff(() => fetchPage(cursor), options);
    items.push(...page.items);
    if (options.stopAfter !== undefined && items.length >= options.stopAfter) {
      return items.slice(0, options.stopAfter);
    }
    if (!page.nextCursor || page.nextCursor === cursor) return items;
    cursor = page.nextCursor;
  }
}

function isTransient(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  return (
    error.name === "ChatReadTransient" ||
    /network|socket hang up|fetch failed|timeout/i.test(error.message)
  );
}

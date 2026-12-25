import { randomUUID } from "node:crypto";
import { redis } from "@/utils/redis";
import { isEmailProviderRateLimitRedisConfigured } from "@/utils/redis/email-provider-rate-limit";
import {
  SLACK_HISTORY_BACKGROUND_CALLS_PER_MINUTE,
  SLACK_HISTORY_CALLS_PER_MINUTE,
} from "./constants";
import { ChatReadDeadline, sleepInSteps } from "./paging";

const WINDOW_MS = 60_000;
const KEY_PREFIX = "chat-read-slack-history";
const REPLIES_KEY_PREFIX = "chat-read-slack-replies";

// A sliding 60 second window per Slack workspace, shared by every person in it
// and by every process, because the Sync button runs in another process than
// the scheduled route. One script reads the clock, drops old calls, and either
// records this call or says how many milliseconds to wait.
const admitScript = `
local time = redis.call('TIME')
local now = tonumber(time[1]) * 1000 + math.floor(tonumber(time[2]) / 1000)
redis.call('ZREMRANGEBYSCORE', KEYS[1], '-inf', now - ${WINDOW_MS})
local used = redis.call('ZCARD', KEYS[1])
local limit = tonumber(ARGV[1])
if used >= limit then
  local oldest = redis.call('ZRANGE', KEYS[1], 0, 0, 'WITHSCORES')
  return math.max(1, tonumber(oldest[2]) + ${WINDOW_MS} - now)
end
redis.call('ZADD', KEYS[1], now, ARGV[2])
redis.call('PEXPIRE', KEYS[1], ${WINDOW_MS + 10_000})
return 0
`;

const memoryWindows = new Map<string, number[]>();

type SlackCallInput = {
  workspaceId: string;
  background: boolean;
  now: () => number;
  sleep: (ms: number) => Promise<void>;
  deadlineAt?: number;
  /** Renews the run's lease before each step of a wait; it throws when the lease is lost. */
  keepAlive?: () => Promise<void>;
};

/**
 * Waits until the workspace may make one more `conversations.history` call.
 * Scheduled reads may use 30 of the 40 calls a minute, so the Sync button and
 * the first read after linking (`background: false`) always find room and wait
 * only for their turn. A scheduled read whose wait would pass `deadlineAt`
 * stops instead of waiting. A wait is slept in steps of a minute at most.
 */
export function takeSlackHistoryCall(input: SlackCallInput): Promise<void> {
  return takeCall(KEY_PREFIX, input);
}

/** The same count of 40 a minute, kept apart, for `conversations.replies`. */
export function takeSlackRepliesCall(input: SlackCallInput): Promise<void> {
  return takeCall(REPLIES_KEY_PREFIX, input);
}

async function takeCall(prefix: string, input: SlackCallInput): Promise<void> {
  const limit = input.background
    ? SLACK_HISTORY_BACKGROUND_CALLS_PER_MINUTE
    : SLACK_HISTORY_CALLS_PER_MINUTE;
  for (;;) {
    const waitMs = await admit(
      `${prefix}:${input.workspaceId}`,
      limit,
      input.now(),
    );
    if (waitMs <= 0) return;
    if (
      input.deadlineAt !== undefined &&
      input.now() + waitMs > input.deadlineAt
    ) {
      throw new ChatReadDeadline();
    }
    await sleepInSteps(waitMs, input.sleep, input.keepAlive);
  }
}

async function admit(key: string, limit: number, now: number): Promise<number> {
  if (isEmailProviderRateLimitRedisConfigured()) {
    try {
      const wait = await redis.eval<string[], number>(
        admitScript,
        [key],
        [String(limit), randomUUID()],
      );
      if (typeof wait === "number" && Number.isFinite(wait) && wait >= 0) {
        return wait;
      }
    } catch {
      // Counting in this process is better than not counting.
    }
  }
  return admitInMemory(key, limit, now);
}

function admitInMemory(key: string, limit: number, now: number) {
  const recent = (memoryWindows.get(key) ?? []).filter(
    (at) => at > now - WINDOW_MS,
  );
  if (recent.length >= limit) {
    memoryWindows.set(key, recent);
    return Math.max(1, recent[0] + WINDOW_MS - now);
  }
  recent.push(now);
  memoryWindows.set(key, recent);
  return 0;
}

/** For tests: forget the in-process counts. */
export function resetSlackHistoryBudgetMemory() {
  memoryWindows.clear();
}

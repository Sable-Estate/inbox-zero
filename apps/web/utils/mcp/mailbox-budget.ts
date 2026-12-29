import { isEmailProviderRateLimitError } from "@/utils/email/is-provider-rate-limit-error";
import { createEmailProvider } from "@/utils/email/provider";
import {
  getEmailProviderRateLimitState,
  getProviderRateLimitDelayMs,
} from "@/utils/email/rate-limit";
import {
  isProviderRateLimitModeError,
  toRateLimitProvider,
} from "@/utils/email/rate-limit-mode-error";
import type { EmailProvider } from "@/utils/email/types";
import type { Logger } from "@/utils/logger";
import { redis } from "@/utils/redis";
import { isEmailProviderRateLimitRedisConfigured } from "@/utils/redis/email-provider-rate-limit";
import { sleep } from "@/utils/sleep";

// Gmail allows one person 6,000 units a minute; AI tools take 4,000 so the
// person's own mail screen always has room.
// https://developers.google.com/workspace/gmail/api/reference/quota
// Microsoft's published Outlook limit is 10,000 requests per 10 minutes per
// app and mailbox (about 1,000 a minute), verified 25 Dec 2026:
// https://learn.microsoft.com/en-us/graph/throttling-limits#outlook-service-limits
// 300 a minute stays well under it.
const BUDGETS = {
  google: { perMinute: 4000, capacity: 4000 },
  microsoft: { perMinute: 300, capacity: 300 },
} as const;

const DEFAULT_BUSY_RETRY_SECONDS = 30;
const BUDGET_KEY_PREFIX = "mcp-mailbox-budget";
const BUDGET_TTL_MS = 120_000;
// A short wait is invisible to the AI app; a longer one becomes a retry answer.
const MAX_BUSY_WAIT_MS = 5000;

export class MailboxBusyError extends Error {
  readonly retryAfterSeconds: number;

  constructor(retryAfterSeconds: number) {
    const seconds = Math.max(1, Math.ceil(retryAfterSeconds));
    super(`This mailbox is busy. Try again in ${seconds} seconds.`);
    this.name = "MailboxBusyError";
    this.retryAfterSeconds = seconds;
  }
}

/** createEmailProvider for connector tools, gated by a per-mailbox AI budget. */
export async function createMcpEmailProvider(
  input: Parameters<typeof createEmailProvider>[0],
  // search_everything answers busy at once rather than waiting inside its
  // overall search deadline; every other tool keeps the short default wait.
  options?: { maxBusyWaitMs?: number },
): Promise<EmailProvider> {
  const providerName = toRateLimitProvider(input.provider);
  if (providerName)
    await waitOutMailboxPause({
      emailAccountId: input.emailAccountId,
      provider: providerName,
      logger: input.logger,
      maxBusyWaitMs: options?.maxBusyWaitMs,
    });
  const provider = await createEmailProvider(input);
  // IMAP has its own limit of connections per mailbox and pause when the
  // server asks to slow down, see utils/imap/client-source.ts.
  if (provider.name === "imap") return provider;
  return withMailboxBudget(provider, {
    emailAccountId: input.emailAccountId,
    provider: provider.name,
    logger: input.logger,
    maxBusyWaitMs: options?.maxBusyWaitMs,
  });
}

/** Seconds a tool should wait before retrying, when the mailbox is busy. */
export function getMailboxBusyRetryAfterSeconds(
  error: unknown,
): number | undefined {
  if (error instanceof MailboxBusyError) return error.retryAfterSeconds;
  if (isProviderRateLimitModeError(error) && error.retryAt) {
    const remainingMs = new Date(error.retryAt).getTime() - Date.now();
    if (remainingMs > 0) return Math.max(1, Math.ceil(remainingMs / 1000));
  }
  return;
}

// One bucket per mailbox, shared by every AI app of that person. Redis time
// makes refill independent of application-server clock skew. A call costing
// more than the whole bucket waits for a full bucket instead of being refused.
const admitScript = `
local time = redis.call('TIME')
local now = tonumber(time[1]) * 1000 + math.floor(tonumber(time[2]) / 1000)
local cost = tonumber(ARGV[1])
local capacity = tonumber(ARGV[2])
local perMinute = tonumber(ARGV[3])
local stored = redis.call('HMGET', KEYS[1], 'tokens', 'at')
local tokens = tonumber(stored[1])
if tokens == nil then tokens = capacity end
local at = tonumber(stored[2]) or now
tokens = math.min(capacity, tokens + math.max(0, now - at) * perMinute / 60000)
local wait = 0
if cost > capacity then
  if tokens < capacity then wait = math.ceil((capacity - tokens) * 60000 / perMinute) end
elseif tokens < cost then
  wait = math.ceil((cost - tokens) * 60000 / perMinute)
end
if wait > 0 then return wait end
redis.call('HSET', KEYS[1], 'tokens', tokens - cost, 'at', now)
redis.call('PEXPIRE', KEYS[1], ${BUDGET_TTL_MS})
return 0
`;

async function admitMailboxBudget({
  emailAccountId,
  provider,
  cost,
  logger,
}: {
  emailAccountId: string;
  provider: "google" | "microsoft";
  cost: number;
  logger: Logger;
}): Promise<number> {
  if (!isEmailProviderRateLimitRedisConfigured()) return 0;
  const budget = BUDGETS[provider];
  try {
    const wait = await redis.eval<string[], number>(
      admitScript,
      [`${BUDGET_KEY_PREFIX}:${provider}:${emailAccountId}`],
      [String(cost), String(budget.capacity), String(budget.perMinute)],
    );
    if (typeof wait !== "number" || !Number.isFinite(wait) || wait < 0)
      return 0;
    return wait;
  } catch (error) {
    // The budget must never be the reason a tool fails.
    logger.warn("Mailbox budget unavailable; letting the call through", {
      error: error instanceof Error ? error.message : error,
    });
    return 0;
  }
}

// Gmail quota units per method, including the requests it makes inside.
const GMAIL_COSTS: Record<string, (args: unknown[]) => number> = {
  searchMessages: (args) => {
    const options = recordArg(args, 0);
    return (
      5 + positiveNumber(options.maxResults, 20) * messageUnitCost(options)
    );
  },
  getMessage: (args) => (recordArg(args, 1).format === "metadata" ? 20 : 60),
  getMessagesBatch: (args) =>
    Math.max(1, Array.isArray(args[0]) ? args[0].length : 0) *
    (recordArg(args, 1).format === "metadata" ? 20 : 60),
  // utils/gmail/thread.ts always asks for the full thread.
  getThreadMessages: () => 120,
  getThreadMessagesInInbox: () => 120,
  getThread: () => 120,
  getThreadsWithQuery: (args) => {
    const options = recordArg(args, 0);
    return 5 + positiveNumber(options.maxResults, 50) * threadUnitCost(options);
  },
  getThreadsWithLabel: (args) =>
    5 + positiveNumber(recordArg(args, 0).maxResults, 50) * 120,
  getThreadsWithParticipant: (args) =>
    5 + positiveNumber(recordArg(args, 0).maxThreads, 5) * 120,
  searchThreads: (args) => {
    const options = recordArg(args, 0);
    return 5 + positiveNumber(options.maxResults, 50) * threadUnitCost(options);
  },
  getAttachment: () => 20,
  getAttachmentStream: () => 20,
  getDrafts: (args) =>
    5 + positiveNumber(recordArg(args, 0).maxResults, 50) * 60,
  getDraftReferenceForMessage: () => 5,
  getMailboxSyncPage: () => 2,
  sendEmail: () => 100,
  sendEmailWithHtml: () => 100,
  sendDraft: () => 100,
  replyToEmail: () => 100,
  forwardEmail: () => 100,
};

// Microsoft Graph counts requests. Cold folder and category lookups are cached
// across calls, so a method is charged its steady-state request count.
const MICROSOFT_COSTS: Record<string, (args: unknown[]) => number> = {
  // One search page plus translateExchangeIds for stable message IDs.
  searchMessages: () => 2,
  getMessagesBatch: (args) =>
    Math.max(1, Array.isArray(args[0]) ? args[0].length : 0),
  getThreadMessagesInInbox: () => 2,
};

function methodCost(
  provider: "google" | "microsoft",
  method: string,
  args: unknown[],
): number {
  if (provider === "google") return (GMAIL_COSTS[method] ?? (() => 20))(args);
  return (MICROSOFT_COSTS[method] ?? (() => 1))(args);
}

const SYNC_METHODS = new Set([
  "getAccessToken",
  "toJSON",
  "isReplyInThread",
  "isSentMessage",
  "getDefaultLabelColor",
]);

function withMailboxBudget(
  provider: EmailProvider,
  {
    emailAccountId,
    provider: providerName,
    logger,
    maxBusyWaitMs = MAX_BUSY_WAIT_MS,
  }: {
    emailAccountId: string;
    provider: "google" | "microsoft";
    logger: Logger;
    maxBusyWaitMs?: number;
  },
): EmailProvider {
  return new Proxy(provider, {
    get(target, property, receiver) {
      const value = Reflect.get(target, property, receiver);
      if (typeof value !== "function") return value;
      const method = String(property);
      if (SYNC_METHODS.has(method))
        return (...args: unknown[]) => value.apply(target, args);

      return async (...args: unknown[]) => {
        const admission = {
          emailAccountId,
          provider: providerName,
          cost: methodCost(providerName, method, args),
          logger,
        };
        let waitMs = await mailboxWaitMs(admission);
        if (waitMs > maxBusyWaitMs) throw new MailboxBusyError(waitMs / 1000);
        if (waitMs > 0) {
          await sleep(waitMs);
          waitMs = await mailboxWaitMs(admission);
          if (waitMs > 0) throw new MailboxBusyError(waitMs / 1000);
        }
        try {
          return await value.apply(target, args);
        } catch (error) {
          if (isEmailProviderRateLimitError({ error, provider: providerName }))
            throw busyErrorFromProvider(error, providerName);
          throw error;
        }
      };
    },
  }) as EmailProvider;
}

async function mailboxWaitMs({
  emailAccountId,
  provider,
  cost,
  logger,
}: {
  emailAccountId: string;
  provider: "google" | "microsoft";
  cost: number;
  logger: Logger;
}): Promise<number> {
  const [budgetWaitMs, pauseMs] = await Promise.all([
    admitMailboxBudget({ emailAccountId, provider, cost, logger }),
    pauseRemainingMs({ emailAccountId, provider, logger }),
  ]);
  return Math.max(budgetWaitMs, pauseMs);
}

async function waitOutMailboxPause({
  emailAccountId,
  provider,
  logger,
  maxBusyWaitMs = MAX_BUSY_WAIT_MS,
}: {
  emailAccountId: string;
  provider: "google" | "microsoft";
  logger: Logger;
  maxBusyWaitMs?: number;
}) {
  const remainingMs = await pauseRemainingMs({
    emailAccountId,
    provider,
    logger,
  });
  if (remainingMs > maxBusyWaitMs)
    throw new MailboxBusyError(remainingMs / 1000);
  if (remainingMs > 0) await sleep(remainingMs);
}

async function pauseRemainingMs({
  emailAccountId,
  provider,
  logger,
}: {
  emailAccountId: string;
  provider: "google" | "microsoft";
  logger: Logger;
}): Promise<number> {
  const state = await getEmailProviderRateLimitState({
    emailAccountId,
    logger,
  });
  if (!state || state.provider !== provider) return 0;
  return Math.max(0, state.retryAt.getTime() - Date.now());
}

function busyErrorFromProvider(
  error: unknown,
  provider: "google" | "microsoft",
): MailboxBusyError {
  if (isProviderRateLimitModeError(error) && error.retryAt) {
    const remainingMs = new Date(error.retryAt).getTime() - Date.now();
    if (remainingMs > 0) return new MailboxBusyError(remainingMs / 1000);
  }
  // The same delay the recorder writes, so the answer matches the pause.
  const delayMs = getProviderRateLimitDelayMs({
    error,
    provider,
    attemptNumber: 1,
  });
  return new MailboxBusyError(
    (delayMs ?? DEFAULT_BUSY_RETRY_SECONDS * 1000) / 1000,
  );
}

function recordArg(args: unknown[], index: number): Record<string, unknown> {
  const value = args[index];
  return value && typeof value === "object"
    ? (value as Record<string, unknown>)
    : {};
}

function positiveNumber(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0
    ? value
    : fallback;
}

function messageUnitCost(options: Record<string, unknown>): number {
  return options.format === "metadata" ? 20 : 60;
}

function threadUnitCost(options: Record<string, unknown>): number {
  return options.messageFormat === "metadata" ? 40 : 120;
}

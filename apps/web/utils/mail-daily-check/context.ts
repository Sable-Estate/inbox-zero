import type { Logger } from "@/utils/logger";
import type { EmailProvider } from "@/utils/email/types";
import type { RunClock } from "@/utils/engine/run-clock";
import { MAX_MESSAGES } from "@/utils/mail-work/check";
import { isEmailProviderRateLimitError } from "@/utils/email/is-provider-rate-limit-error";
import { withRateLimitRecording } from "@/utils/email/rate-limit";

const PAGE_SIZE = 500;

export type RunContext = {
  clock: RunClock;
  /** False once the run has stopped waiting; late answers change nothing. */
  isOpen: () => boolean;
  logger: Logger;
  /**
   * Runs a call to one mailbox. A rate limit it answers is recorded for that
   * mailbox and kept for the run: later calls to it fail without a call.
   */
  call: <T>(target: CallTarget, operation: () => Promise<T>) => Promise<T>;
  /** The rate-limit error kept for a mailbox in this run, if any. */
  limitOf: (emailAccountId: string) => unknown;
};

export type CallTarget = {
  emailAccountId: string;
  providerName?: string | null;
};

export class OutOfTimeError extends Error {
  constructor() {
    super("The run is out of time");
    this.name = "OutOfTime";
  }
}

/** The daily check doesn't read IMAP mailboxes yet. */
export class ImapNotCheckedError extends Error {
  constructor() {
    super("The daily check does not read IMAP mailboxes");
    this.name = "ImapNotChecked";
  }
}

export class TooManyMessagesError extends Error {
  constructor() {
    super("More messages than the check reads");
    this.name = "TooManyMessages";
  }
}

export function createCallGuard(logger: Logger) {
  const limited = new Map<string, unknown>();
  const call: RunContext["call"] = (target, operation) => {
    const kept = limited.get(target.emailAccountId);
    if (kept) return Promise.reject(kept);
    return withRateLimitRecording(
      {
        emailAccountId: target.emailAccountId,
        provider: target.providerName,
        logger: logger.with({ emailAccountId: target.emailAccountId }),
        source: "cron/mail-daily-check",
      },
      async () => {
        try {
          return await operation();
        } catch (error) {
          if (
            isEmailProviderRateLimitError({
              error,
              provider: target.providerName,
            })
          ) {
            limited.set(target.emailAccountId, error);
          }
          throw error;
        }
      },
    );
  };
  return { call, limitOf: (id: string) => limited.get(id) };
}

export function ensureTime({ clock, isOpen }: RunContext) {
  if (clock.expired() || !isOpen()) throw new OutOfTimeError();
}

/** Ids since `after`, without a date. Throws if there are more than the limit. */
export async function listMessageIds({
  ctx,
  emailAccountId,
  provider,
  folder,
  after,
}: {
  ctx: RunContext;
  emailAccountId: string;
  provider: EmailProvider;
  folder: "inbox" | "sent";
  after: Date;
}) {
  const messages = new Map<string, string | undefined>();
  const seenPageTokens = new Set<string>();
  let pageToken: string | undefined;
  do {
    ensureTime(ctx);
    const page = await ctx.call(
      { emailAccountId, providerName: provider.name },
      () =>
        provider.getMessageIdsInFolder({
          folder,
          after,
          maxResults: PAGE_SIZE,
          pageToken,
        }),
    );
    for (const { id, threadId } of page.messages) messages.set(id, threadId);
    if (messages.size > MAX_MESSAGES) throw new TooManyMessagesError();
    pageToken = page.nextPageToken;
    if (pageToken) {
      if (seenPageTokens.has(pageToken)) {
        throw new Error("Got the same page twice");
      }
      seenPageTokens.add(pageToken);
    }
  } while (pageToken);
  return messages;
}

export function chunk<T>(items: T[], size: number) {
  const chunks: T[][] = [];
  for (let i = 0; i < items.length; i += size) {
    chunks.push(items.slice(i, i + size));
  }
  return chunks;
}

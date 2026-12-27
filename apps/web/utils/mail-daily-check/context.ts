import type { Logger } from "@/utils/logger";
import type { EmailProvider } from "@/utils/email/types";
import type { RunClock } from "@/utils/engine/run-clock";
import { MAX_MESSAGES } from "@/utils/mail-work/check";

const PAGE_SIZE = 500;

export type RunContext = {
  clock: RunClock;
  /** False once the run has stopped waiting; late answers change nothing. */
  isOpen: () => boolean;
  logger: Logger;
};

export class OutOfTimeError extends Error {
  constructor() {
    super("The run is out of time");
    this.name = "OutOfTime";
  }
}

export class TooManyMessagesError extends Error {
  constructor() {
    super("More messages than the check reads");
    this.name = "TooManyMessages";
  }
}

export function ensureTime({ clock, isOpen }: RunContext) {
  if (clock.expired() || !isOpen()) throw new OutOfTimeError();
}

/** Ids since `after`, without a date. Throws if there are more than the limit. */
export async function listMessageIds({
  ctx,
  provider,
  folder,
  after,
}: {
  ctx: RunContext;
  provider: EmailProvider;
  folder: "inbox" | "sent";
  after: Date;
}) {
  const messages = new Map<string, string | undefined>();
  const seenPageTokens = new Set<string>();
  let pageToken: string | undefined;
  do {
    ensureTime(ctx);
    const page = await provider.getMessageIdsInFolder({
      folder,
      after,
      maxResults: PAGE_SIZE,
      pageToken,
    });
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

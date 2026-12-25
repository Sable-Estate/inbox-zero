import { Prisma } from "@/generated/prisma/client";
import prisma from "@/utils/prisma";
import type { Logger } from "@/utils/logger";
import { isEmailProviderRateLimitError } from "@/utils/email/is-provider-rate-limit-error";
import { isMessageNotFoundError } from "@/utils/email/is-message-not-found-error";
import { getProviderRateLimitRetryAfterSeconds } from "@/utils/email/rate-limit";

const MINUTE_MS = 60 * 1000;
const DEFAULT_RATE_LIMIT_WAIT_MS = MINUTE_MS;

// Longer than the five minutes of the message lock.
export const LOCK_HELD_WAIT_MS = 6 * MINUTE_MS;
export const FAILURE_WAIT_MS = MINUTE_MS;

// Not a message: while a mail check is unfinished, the row with this id holds
// the lease of the mailbox, the tries and the start of the 24 hours.
export const MAIL_CHECK_ROW_ID = "mail-check";

type MailWorkKey = { emailAccountId: string; messageId: string };

/** Rows that are there already keep their state. Throws if nothing is saved. */
export async function saveMailWork(
  messages: (MailWorkKey & {
    threadId?: string | null;
    lastErrorName?: string;
  })[],
  waitMs: number,
  now = new Date(),
) {
  if (messages.length === 0) return;
  await prisma.mailWork.createMany({
    data: messages.map((message) => ({
      ...message,
      createdAt: now,
      nextTryAt: new Date(now.getTime() + waitMs),
    })),
    skipDuplicates: true,
  });
}

/**
 * The message is done or not for processing. If the row can't be removed, the
 * worker finds the message done and removes it.
 */
export async function finishMailWork(
  { emailAccountId, messageId }: MailWorkKey,
  logger: Logger,
) {
  try {
    await prisma.mailWork.deleteMany({ where: { emailAccountId, messageId } });
  } catch (error) {
    logger.warn("Failed to remove finished mail work", {
      errorName: getErrorName(error),
    });
  }
}

/**
 * A webhook could not finish a message whose row is saved. If this can't be
 * noted, the row is still due after its first wait.
 */
export async function noteMailWorkFailure(
  { emailAccountId, messageId }: MailWorkKey,
  {
    error,
    provider,
    logger,
  }: { error: unknown; provider?: string | null; logger: Logger },
) {
  if (isMessageNotFoundError(error)) {
    await finishMailWork({ emailAccountId, messageId }, logger);
    return;
  }

  const now = new Date();
  try {
    if (isEmailProviderRateLimitError({ error, provider })) {
      await postponeMailbox(
        emailAccountId,
        getRateLimitRetryAt({ error, provider, now }),
      );
      return;
    }
    // Once the worker has tried it, the longer waits of the worker count.
    await prisma.mailWork.updateMany({
      where: { emailAccountId, messageId, tries: 0, givenUpAt: null },
      data: {
        nextTryAt: new Date(now.getTime() + FAILURE_WAIT_MS),
        lastErrorName: getErrorName(error),
      },
    });
  } catch (updateError) {
    logger.warn("Failed to note a mail work failure", {
      errorName: getErrorName(updateError),
    });
  }
}

/** No open row of the mailbox is tried before `until`. Not counted as a try. */
export async function postponeMailbox(emailAccountId: string, until: Date) {
  await prisma.mailWork.updateMany({
    where: { emailAccountId, givenUpAt: null, nextTryAt: { lt: until } },
    data: { nextTryAt: until },
  });
}

export function getRateLimitRetryAt({
  error,
  provider,
  now,
}: {
  error: unknown;
  provider?: string | null;
  now: Date;
}) {
  const seconds = getProviderRateLimitRetryAfterSeconds({ error, provider });
  return new Date(
    now.getTime() + (seconds ? seconds * 1000 : DEFAULT_RATE_LIMIT_WAIT_MS),
  );
}

// Messages of errors can quote mail, so only the name is kept or logged.
export function getErrorName(error: unknown) {
  return error instanceof Error ? error.name.slice(0, 100) : "UnknownError";
}

export function timestamp(date: Date) {
  return Prisma.sql`${date.toISOString()}::timestamp`;
}

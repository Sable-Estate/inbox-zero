import { createScopedLogger } from "@/utils/logger";
import { redis } from "@/utils/redis";
import {
  acquireOwnedLock,
  clearOwnedLock,
  markOwnedLockProcessed,
} from "@/utils/redis/owned-lock";

const OUTBOUND_PROCESSING_TTL_SECONDS = 60 * 30;
const OUTBOUND_PROCESSED_TTL_SECONDS = 60 * 60 * 24 * 30;
const OUTBOUND_PROCESSED_STATUS = "processed";
// Longer than a message can stay in the mail work list.
const DONE_TTL_SECONDS = 60 * 60 * 25;

type MessageKey = { userEmail: string; messageId: string };

/**
 * `alreadyDone` tells a message that was finished from one whose lock is only
 * held: by a run that is still busy, or by a server that stopped.
 */
export async function withMessageProcessingLock(
  { userEmail, messageId }: MessageKey,
  fn: () => Promise<unknown>,
): Promise<{ skipped: boolean; alreadyDone?: true }> {
  const key = getProcessingMessageKey({ userEmail, messageId });
  const lockToken = await acquireOwnedLock({
    key,
    processingTtlSeconds: 60 * 5,
  });
  if (!lockToken) {
    return (await isMessageDone({ userEmail, messageId }))
      ? { skipped: true, alreadyDone: true }
      : { skipped: true };
  }

  try {
    await fn();
  } catch (error) {
    try {
      await clearOwnedLock({ key, lockToken });
    } catch (clearError) {
      createScopedLogger("message-processing").warn(
        "Failed to clear message processing lock",
        { error: clearError },
      );
    }
    throw error;
  }

  // Keep the lock until its TTL expires to dedupe successful processing.
  await markMessageDone({ userEmail, messageId });
  return { skipped: false };
}

/** False when Redis can't tell; the lock and the rule check still guard. */
export async function isMessageDone(message: MessageKey): Promise<boolean> {
  try {
    return (await redis.get(getMessageDoneKey(message))) != null;
  } catch (error) {
    createScopedLogger("message-processing").warn(
      "Failed to read whether a message is done",
      { error },
    );
    return false;
  }
}

/** False when Redis can't tell, like `isMessageDone`. */
export async function isMessageMovedIn(message: MessageKey): Promise<boolean> {
  try {
    return (await redis.get(getMessageMovedInKey(message))) != null;
  } catch (error) {
    createScopedLogger("message-processing").warn(
      "Failed to read whether a message was moved in",
      { error },
    );
    return false;
  }
}

/**
 * Like `isMessageDone`, and tells moved-in mail too, but a failed read throws:
 * a check that counts mail must not take "can't tell" for "not done".
 */
export async function readMessageMarks(
  message: MessageKey,
): Promise<{ done: boolean; movedIn: boolean }> {
  const [done, movedIn] = await Promise.all([
    redis.get(getMessageDoneKey(message)),
    redis.get(getMessageMovedInKey(message)),
  ]);
  return { done: done != null, movedIn: movedIn != null };
}

/**
 * Gmail mail that is put into the inbox later gets only a label event, which
 * runs no rules and leaves no done mark. This mark tells it from missed mail.
 */
export async function markMessageMovedIn(message: MessageKey) {
  try {
    await redis.set(getMessageMovedInKey(message), "1", {
      ex: DONE_TTL_SECONDS,
    });
  } catch (error) {
    createScopedLogger("message-processing").warn(
      "Failed to mark a message as moved in",
      { error },
    );
  }
}

/**
 * The lock token once for each message, then null, so that a second try can't
 * answer again. Free the claim only if it is certain that nothing was sent.
 */
export async function claimFilingReplyAnswer({
  emailAccountId,
  messageId,
}: {
  emailAccountId: string;
  messageId: string;
}): Promise<string | null> {
  const token = await acquireOwnedLock({
    key: getFilingReplyAnswerKey({ emailAccountId, messageId }),
    processingTtlSeconds: DONE_TTL_SECONDS,
  });
  return token;
}

async function markMessageDone(message: MessageKey) {
  try {
    await redis.set(getMessageDoneKey(message), "1", { ex: DONE_TTL_SECONDS });
  } catch (error) {
    createScopedLogger("message-processing").warn(
      "Failed to mark a message as done",
      { error },
    );
  }
}

export function getMessageDoneKey({ userEmail, messageId }: MessageKey) {
  return `message-done:${userEmail}:${messageId}`;
}

export function getMessageMovedInKey({ userEmail, messageId }: MessageKey) {
  return `message-moved-in:${userEmail}:${messageId}`;
}

export function getProcessingMessageKey({ userEmail, messageId }: MessageKey) {
  return `processing-message:${userEmail}:${messageId}`;
}

export function getFilingReplyAnswerKey({
  emailAccountId,
  messageId,
}: OutboundMessageKey) {
  return `filing-reply-answer:${emailAccountId}:${messageId}`;
}

type OutboundMessageKey = {
  emailAccountId: string;
  messageId: string;
  lockToken?: string;
};

export async function acquireOutboundMessageLock({
  emailAccountId,
  messageId,
}: OutboundMessageKey): Promise<string | null> {
  return acquireOwnedLock({
    key: getOutboundMessageKey({ emailAccountId, messageId }),
    processingTtlSeconds: OUTBOUND_PROCESSING_TTL_SECONDS,
  });
}

export async function markOutboundMessageProcessed({
  emailAccountId,
  messageId,
  lockToken,
}: OutboundMessageKey): Promise<boolean> {
  return markOwnedLockProcessed({
    key: getOutboundMessageKey({ emailAccountId, messageId }),
    lockToken,
    processedStatus: OUTBOUND_PROCESSED_STATUS,
    processedTtlSeconds: OUTBOUND_PROCESSED_TTL_SECONDS,
  });
}

export async function clearOutboundMessageLock({
  emailAccountId,
  messageId,
  lockToken,
}: OutboundMessageKey): Promise<boolean> {
  return clearOwnedLock({
    key: getOutboundMessageKey({ emailAccountId, messageId }),
    lockToken,
  });
}

export function getOutboundMessageKey({
  emailAccountId,
  messageId,
}: OutboundMessageKey) {
  return `reply-tracker:outbound-message:${emailAccountId}:${messageId}`;
}

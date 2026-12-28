import "server-only";
import type { FinishOutgoingHtml } from "@/utils/email/types";
import type { Logger } from "@/utils/logger";
import {
  discardUnsentMessageOpen,
  finishTrackedSend,
  isKnownNotSent,
  trackSentMessageHtml,
} from "./sent-message-open.server";

/**
 * Runs a reply or a forward so its finished HTML gets the tracking picture and,
 * once the provider accepted it, the email is tied to its row and file links.
 * The send keeps whatever look, quote, recipients and attachments it has; a
 * failure in the tracking steps never fails or repeats the send.
 */
export async function sendWithOpenTracking<
  T extends { messageId?: string | null },
>({
  emailAccountId,
  threadId,
  logger,
  send,
  resolveMessageId,
  beforeSend,
  onAccepted,
}: {
  emailAccountId: string;
  threadId?: string | null;
  logger: Logger;
  /**
   * `accepted` is for a provider with steps after the yes (IMAP files a copy):
   * it runs `onAccepted` at the yes; otherwise it runs once `send` returns.
   */
  send: (
    finishHtml: FinishOutgoingHtml,
    accepted: (result: T) => Promise<void>,
  ) => Promise<T>;
  /** Finds the message id when the provider gave none. Its failure is ignored. */
  resolveMessageId?: () => Promise<string | null | undefined>;
  /**
   * Runs once, as the last step of finishing the HTML: providers finish it
   * after their downloads and draft creation, directly before they send.
   */
  beforeSend?: () => Promise<void>;
  /** Runs once, directly after the provider accepted the email. Its failure is ignored. */
  onAccepted?: (result: T) => Promise<void>;
}): Promise<T> {
  let acceptedRun: Promise<void> | undefined;
  const accepted = (sent: T) => {
    acceptedRun ??= (onAccepted?.(sent) ?? Promise.resolve()).catch((error) => {
      logger.error("Failed to record an accepted send", { error });
    });
    return acceptedRun;
  };
  const tracked: { token: string | null; html?: string } = { token: null };
  // A provider that asks twice gets the first answer, so only one row exists.
  let finished: Promise<string> | undefined;
  const finishHtml: FinishOutgoingHtml = (html) => {
    finished ??= trackSentMessageHtml({
      emailAccountId,
      threadId,
      html,
      logger,
    }).then(async (result) => {
      tracked.token = result.token;
      tracked.html = result.html;
      await beforeSend?.();
      return result.html;
    });
    return finished;
  };

  let result: T;
  try {
    result = await send(finishHtml, accepted);
  } catch (error) {
    if (isKnownNotSent(error))
      await discardUnsentMessageOpen({ token: tracked.token, logger });
    throw error;
  }
  const sentAt = new Date();
  await accepted(result);
  let messageId = result?.messageId;
  if (!messageId && resolveMessageId) {
    messageId = (await resolveMessageId().catch(() => null)) || undefined;
  }
  await finishTrackedSend({
    token: tracked.token,
    sentAt,
    messageId,
    threadId,
    html: tracked.html,
    logger,
  });
  return messageId && messageId !== result?.messageId
    ? ({ ...result, messageId } as T)
    : result;
}

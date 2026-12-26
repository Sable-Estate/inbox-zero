import "server-only";
import type { FinishOutgoingHtml } from "@/utils/email/types";
import type { Logger } from "@/utils/logger";
import {
  finishTrackedSend,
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
}: {
  emailAccountId: string;
  threadId?: string | null;
  logger: Logger;
  send: (finishHtml: FinishOutgoingHtml) => Promise<T>;
  /** Finds the message id when the provider gave none. Its failure is ignored. */
  resolveMessageId?: () => Promise<string | null | undefined>;
}): Promise<T> {
  const tracked: { token: string | null; html?: string } = { token: null };
  const finishHtml: FinishOutgoingHtml = async (html) => {
    const result = await trackSentMessageHtml({
      emailAccountId,
      threadId,
      html,
      logger,
    });
    tracked.token = result.token;
    tracked.html = result.html;
    return result.html;
  };

  const result = await send(finishHtml);
  const sentAt = new Date();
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

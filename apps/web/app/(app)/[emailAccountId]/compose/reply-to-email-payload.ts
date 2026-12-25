import type { SendEmailBody } from "@/utils/types/mail";
import type { ReplyingToEmail } from "@/app/(app)/[emailAccountId]/compose/ComposeEmailForm";

/**
 * The thread metadata a compose sends alongside the message.
 *
 * The thread id alone is enough for the provider to keep the message in its
 * conversation, so a forward, which has no message to reply to, still belongs
 * to the thread it was forwarded from.
 */
export function getReplyToEmailPayload(
  replyingToEmail:
    | Pick<
        ReplyingToEmail,
        | "threadId"
        | "headerMessageId"
        | "references"
        | "messageId"
        | "forwardedMessageId"
      >
    | undefined,
  options?: {
    /**
     * Sending from a mailbox other than the one that received the email: the
     * thread id and message ids belong to the first mailbox, so only the
     * headers that keep the conversation travel.
     */
    fromOtherMailbox?: boolean;
  },
): SendEmailBody["replyToEmail"] | undefined {
  const threadId = replyingToEmail?.threadId?.trim();
  // A payload already stripped for another mailbox has headers only.
  if (options?.fromOtherMailbox || !threadId) {
    const headerMessageId = replyingToEmail?.headerMessageId?.trim();
    if (!headerMessageId) return;
    const references = replyingToEmail?.references;
    return { headerMessageId, ...(references ? { references } : {}) };
  }

  const headerMessageId = replyingToEmail?.headerMessageId?.trim();
  const references = replyingToEmail?.references;
  const messageId = replyingToEmail?.messageId;
  const forwardedMessageId = replyingToEmail?.forwardedMessageId;

  return {
    threadId,
    ...(headerMessageId ? { headerMessageId } : {}),
    ...(references ? { references } : {}),
    ...(messageId ? { messageId } : {}),
    ...(forwardedMessageId ? { forwardedMessageId } : {}),
  };
}

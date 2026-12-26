import { createReplyContent } from "@/utils/gmail/reply";
import type { ReplyingToEmail } from "@/app/(app)/[emailAccountId]/compose/ComposeEmailForm";
import type { ParsedMessage } from "@/utils/types";

/**
 * A follow-up to an email of the person's own: the same conversation, the same
 * people, no "Re:", the original quoted below, sent from the same address.
 */
export function buildFollowUpReply({
  message,
  draftHtml,
  timeZone,
}: {
  message: ParsedMessage;
  draftHtml: string;
  timeZone?: string | null;
}): ReplyingToEmail {
  const { html } = createReplyContent({
    message,
    timeZone: timeZone ?? undefined,
  });
  return {
    to: message.headers.to,
    fromHint: message.headers.from,
    subject: message.headers.subject,
    headerMessageId: message.headers["message-id"] || undefined,
    messageId: message.id || undefined,
    threadId: message.threadId || undefined,
    cc: message.headers.cc,
    bcc: message.headers.bcc,
    references: message.headers.references,
    answered: {
      headerMessageId: message.headers["message-id"] || undefined,
      references: message.headers.references || undefined,
    },
    draftHtml,
    quotedContentHtml: html,
  };
}

/**
 * The key under which the mail composer keeps what the person types in a reply
 * to this email, so a reopened window shows it. Today may not load the mail
 * engine, so the key is built here the same way.
 */
export function getFollowUpDraftSessionId(messageId: string) {
  return `${messageId}:reply`;
}

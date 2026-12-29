type RowIdInput = {
  isInlineReply: boolean;
  isNewCompose: boolean;
  replyThreadId?: string;
  replyMessageId?: string;
  draftKeyMessageId?: string;
  localThreadId?: string;
  localMessageId?: string;
  requestId: string;
};

/**
 * The ids a send uses to show and hide rows in the mailbox that holds the
 * letter. A reply sent from another mailbox is still held there, so its row
 * is in the conversation it answers.
 */
export function getReaderRowIds(input: RowIdInput) {
  const threadId =
    input.replyThreadId?.trim() || input.localThreadId || input.requestId;
  const messageId =
    (input.isInlineReply ? input.draftKeyMessageId : input.replyMessageId) ??
    input.localMessageId ??
    input.requestId;
  return {
    threadId,
    messageIds: input.isNewCompose ? [] : [messageId],
  };
}

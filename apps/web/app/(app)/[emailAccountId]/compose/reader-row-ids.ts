type RowIdInput = {
  /** The reply is sent from another mailbox than the one holding the thread. */
  fromOtherMailbox: boolean;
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
 * The ids a send uses to show and hide rows in the mailbox it is sent from.
 * The open conversation's row belongs to the first mailbox, so a reply sent
 * from another mailbox shows no row for it and the sent letter stands alone.
 */
export function getReaderRowIds(input: RowIdInput) {
  if (input.fromOtherMailbox)
    return { threadId: input.requestId, messageIds: [] as string[] };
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

/** The first mailbox's message ids mean nothing to the mailbox that sends later. */
export function getScheduledMessageIds({
  fromOtherMailbox,
  draftKeyMessageId,
}: {
  fromOtherMailbox: boolean;
  draftKeyMessageId?: string;
}) {
  return draftKeyMessageId && !fromOtherMailbox ? [draftKeyMessageId] : [];
}

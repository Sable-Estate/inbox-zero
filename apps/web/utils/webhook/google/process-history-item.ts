import type { gmail_v1 } from "@googleapis/gmail";
import type { ProcessHistoryOptions } from "@/utils/webhook/google/types";
import { HistoryEventType } from "@/utils/webhook/google/types";
import { createEmailProvider } from "@/utils/email/provider";
import { handleLabelRemovedEvent } from "@/utils/webhook/google/process-label-removed-event";
import { handleLabelAddedEvent } from "@/utils/webhook/google/process-label-added-event";
import { processHistoryItem as processHistoryItemShared } from "@/utils/webhook/process-history-item";
import {
  markMessageMovedIn,
  withMessageProcessingLock,
} from "@/utils/redis/message-processing";
import { GmailLabel } from "@/utils/gmail/label";
import type { Logger } from "@/utils/logger";
import { isMessageNotFoundError } from "@/utils/email/is-message-not-found-error";
import type { ParsedMessage } from "@/utils/types";

/** `lock-held`: another run has the message, and may have stopped with it. */
type HistoryItemOutcome = "handled" | "lock-held";

export async function processHistoryItem(
  historyItem: {
    type: HistoryEventType;
    item:
      | gmail_v1.Schema$HistoryMessageAdded
      | gmail_v1.Schema$HistoryLabelAdded
      | gmail_v1.Schema$HistoryLabelRemoved;
    bulkRemovedLabelIds?: Set<string>;
  },
  options: ProcessHistoryOptions,
  logger: Logger,
): Promise<HistoryItemOutcome> {
  const {
    emailAccount,
    hasAutomationRules,
    hasAiAccess,
    matchingOnly,
    rules,
    spamLearnedThreadIds,
  } = options;
  const { type, item, bulkRemovedLabelIds } = historyItem;
  const messageId = item.message?.id;
  const threadId = item.message?.threadId;
  const emailAccountId = emailAccount.id;

  if (!messageId || !threadId) return "handled";

  logger.info("Gmail history item received", {
    eventType: type,
    labelIds: item.message?.labelIds,
  });

  const provider =
    options.provider ??
    (await createEmailProvider({
      emailAccountId,
      provider: "google",
      logger,
    }));

  const lockAndProcessShared = async (
    message?: ParsedMessage,
  ): Promise<HistoryItemOutcome> => {
    const result = await withMessageProcessingLock(
      { userEmail: emailAccount.email, messageId },
      () =>
        processHistoryItemShared(
          { messageId, threadId, message },
          {
            provider,
            isNewMessage: type === HistoryEventType.MESSAGE_ADDED,
            emailAccount,
            hasAutomationRules,
            hasAiAccess,
            matchingOnly,
            rules,
            logger,
          },
        ),
    );
    if (result.skipped)
      logger.info("Skipping. Message already being processed.");
    return result.skipped && !result.alreadyDone ? "lock-held" : "handled";
  };

  // Learning from label changes is a rule step.
  if (matchingOnly && type === HistoryEventType.MESSAGE_ADDED) {
    const labelIds = item.message?.labelIds;
    if (labelIds?.includes(GmailLabel.SENT)) return lockAndProcessShared();
    if (labelIds) return "handled";

    let message: ParsedMessage;
    try {
      message = await provider.getMessage(messageId);
    } catch (error) {
      if (isMessageNotFoundError(error)) return "handled";
      throw error;
    }
    return provider.isSentMessage(message)
      ? lockAndProcessShared(message)
      : "handled";
  }

  if (matchingOnly && type !== HistoryEventType.MESSAGE_ADDED) {
    const isSentLabel =
      type === HistoryEventType.LABEL_ADDED &&
      (item as gmail_v1.Schema$HistoryLabelAdded).labelIds?.includes(
        GmailLabel.SENT,
      );
    return isSentLabel ? lockAndProcessShared() : "handled";
  }

  // Handle Google-specific label events
  if (type === HistoryEventType.LABEL_REMOVED) {
    const labelRemovedItem = item as gmail_v1.Schema$HistoryLabelRemoved;
    if (labelRemovedItem.labelIds?.includes(GmailLabel.SPAM)) {
      spamLearnedThreadIds.delete(threadId);
    }

    logger.info("Processing label removed event for learning");
    await handleLabelRemovedEvent(
      labelRemovedItem,
      {
        emailAccount,
        provider,
        bulkRemovedLabelIds,
      },
      logger,
    );
    return "handled";
  } else if (type === HistoryEventType.LABEL_ADDED) {
    const labelAddedItem = item as gmail_v1.Schema$HistoryLabelAdded;

    if (labelAddedItem.labelIds?.includes(GmailLabel.SENT)) {
      return lockAndProcessShared();
    }

    if (messageId && labelAddedItem.labelIds?.includes(GmailLabel.INBOX)) {
      await markMessageMovedIn({
        userEmail: emailAccount.email,
        messageId,
      });
    }

    logger.info("Processing label added event for learning");
    await handleLabelAddedEvent(
      labelAddedItem,
      {
        emailAccount,
        provider,
        spamLearnedThreadIds,
      },
      logger,
    );
    return "handled";
  }

  return lockAndProcessShared();
}

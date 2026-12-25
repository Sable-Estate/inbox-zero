"use server";

import { z } from "zod";
import { actionClient } from "@/utils/actions/safe-action";
import { SafeError } from "@/utils/error";
import { chatReadProviderBody } from "@/utils/actions/chat-read.validation";
import { isChatReadEnabled } from "@/utils/messaging/chat-read/config";
import { runChatReadFirstSync } from "@/utils/messaging/chat-read/connect";
import {
  disconnectChatReadConnection,
  findChatReadConnection,
  markChatConversationRead,
  markChatConversationUnread,
  setChatConversationDone,
} from "@/utils/messaging/chat-read/store";
import { resubscribeTeamsChatRead } from "@/utils/messaging/chat-read/handle-callback";
import { ChatReadProvider } from "@/generated/prisma/enums";

/**
 * Disconnecting deletes the stored tokens, conversations and messages of the
 * caller's own read connection. It never reads or writes `MessagingChannel`, so
 * the notification bot's install for the same workspace is untouched.
 */
export const disconnectChatReadAction = actionClient
  .metadata({ name: "disconnectChatRead" })
  .inputSchema(chatReadProviderBody)
  .action(async ({ ctx: { emailAccountId, logger }, parsedInput }) => {
    assertEnabled();
    const result = await disconnectChatReadConnection({
      emailAccountId,
      provider: parsedInput.provider,
      logger,
    });
    logger.info("Chat read connection disconnected", {
      provider: parsedInput.provider,
      removedConversations: result.removedConversations,
      removedMessages: result.removedMessages,
    });
    return result;
  });

/** Re-runs the 30-day first sync for the caller's own connection. */
export const syncChatReadAction = actionClient
  .metadata({ name: "syncChatRead" })
  .inputSchema(chatReadProviderBody)
  .action(async ({ ctx: { emailAccountId, logger }, parsedInput }) => {
    assertEnabled();
    const connection = await findChatReadConnection({
      emailAccountId,
      provider: parsedInput.provider,
    });
    if (!connection) throw new SafeError("Chat connection not found");

    const result = await runChatReadFirstSync({
      connectionId: connection.id,
      provider: parsedInput.provider,
      logger,
    });
    if (!result) throw new SafeError("Chat connection not found");

    if (parsedInput.provider === ChatReadProvider.TEAMS) {
      await resubscribeTeamsChatRead({ connectionId: connection.id, logger });
    }

    return {
      conversations: result.conversations,
      messages: result.messages,
      rateLimited: result.rateLimited,
      failedConversations: result.failedConversations.length,
    };
  });

export const markChatReadAction = actionClient
  .metadata({ name: "markChatRead" })
  .inputSchema(z.object({ conversationId: z.string().min(1).max(64) }))
  .action(
    async ({ ctx: { emailAccountId }, parsedInput: { conversationId } }) => {
      assertEnabled();
      await markChatConversationRead({ emailAccountId, conversationId });
    },
  );

export const markChatUnreadAction = actionClient
  .metadata({ name: "markChatUnread" })
  .inputSchema(z.object({ conversationId: z.string().min(1).max(64) }))
  .action(
    async ({ ctx: { emailAccountId }, parsedInput: { conversationId } }) => {
      assertEnabled();
      await markChatConversationUnread({ emailAccountId, conversationId });
    },
  );

export const setChatDoneAction = actionClient
  .metadata({ name: "setChatDone" })
  .inputSchema(
    z.object({ conversationId: z.string().min(1).max(64), done: z.boolean() }),
  )
  .action(async ({ ctx: { emailAccountId }, parsedInput }) => {
    assertEnabled();
    await setChatConversationDone({ emailAccountId, ...parsedInput });
  });

function assertEnabled(): void {
  if (!isChatReadEnabled()) {
    throw new SafeError("Chat connections are not enabled");
  }
}

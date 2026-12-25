import { ChatReadProvider } from "@/generated/prisma/enums";
import type { Logger } from "@/utils/logger";
import prisma from "@/utils/prisma";
import { drainPages } from "./paging";
import { createSlackChatReadClient } from "./slack-client";

export type MembershipCleanupCounts = {
  connections: number;
  expiredConnections: number;
  conversations: number;
  messages: number;
  lastConnectionId: string | null;
};

/**
 * Removes stored Slack conversations and messages whose owner is not a member
 * of the conversation, checked with that person's own connection. A connection
 * whose token has expired has all its Slack rows removed; the next sync brings
 * back what the person can see.
 *
 * Resumable: connections are handled in id order, and `afterConnectionId` picks
 * up after the last one a previous run finished. With `dryRun` nothing is
 * changed and only counts are returned.
 */
export async function cleanChatReadMembership(input: {
  dryRun: boolean;
  afterConnectionId?: string | null;
  logger: Logger;
  fetchImpl?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
}): Promise<MembershipCleanupCounts> {
  const counts: MembershipCleanupCounts = {
    connections: 0,
    expiredConnections: 0,
    conversations: 0,
    messages: 0,
    lastConnectionId: input.afterConnectionId ?? null,
  };

  const allConnections = await prisma.chatReadConnection.findMany({
    where: { provider: ChatReadProvider.SLACK },
    select: { id: true, accessToken: true, expiresAt: true },
  });
  const afterId = input.afterConnectionId;
  const connections = allConnections
    .filter((connection) => !afterId || connection.id > afterId)
    .sort((left, right) => (left.id < right.id ? -1 : 1));

  for (const connection of connections) {
    const memberOf = await listMemberConversationIds(connection, input);

    const stored = await prisma.chatReadConversation.findMany({
      where: { connectionId: connection.id },
      select: { id: true, providerConversationId: true },
    });
    const doomed = stored.filter(
      (conversation) => !memberOf?.has(conversation.providerConversationId),
    );

    if (!memberOf) counts.expiredConnections += 1;
    counts.connections += 1;
    counts.conversations += doomed.length;

    const doomedIds = doomed.map((conversation) => conversation.id);
    const messages = await prisma.chatReadMessage.count({
      where: { conversationId: { in: doomedIds } },
    });
    counts.messages += messages;

    if (!input.dryRun && doomedIds.length > 0) {
      await prisma.chatReadMessage.deleteMany({
        where: { conversationId: { in: doomedIds } },
      });
      await prisma.chatReadConversation.deleteMany({
        where: { id: { in: doomedIds } },
      });
    }

    counts.lastConnectionId = connection.id;
  }

  return counts;
}

/** Null when the person's own token can no longer be used. */
async function listMemberConversationIds(
  connection: { accessToken: string | null; expiresAt: Date | null },
  input: {
    logger: Logger;
    fetchImpl?: typeof fetch;
    sleep?: (ms: number) => Promise<void>;
  },
): Promise<Set<string> | null> {
  if (!connection.accessToken) return null;
  if (connection.expiresAt && connection.expiresAt.getTime() < Date.now()) {
    return null;
  }

  const client = createSlackChatReadClient({
    userToken: connection.accessToken,
    fetchImpl: input.fetchImpl,
  });
  try {
    const conversations = await drainPages(
      (cursor) => client.listConversations(cursor),
      {
        label: "slack-membership-cleanup",
        logger: input.logger,
        sleep: input.sleep,
      },
    );
    return new Set(
      conversations
        .filter((conversation) => conversation.is_member !== false)
        .map((conversation) => conversation.id),
    );
  } catch (error) {
    input.logger.warn("Slack membership check failed, treating as expired", {
      error: error instanceof Error ? error.message : String(error),
    });
    return null;
  }
}

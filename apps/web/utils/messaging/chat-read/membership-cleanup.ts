import { ChatReadProvider } from "@/generated/prisma/enums";
import type { Logger } from "@/utils/logger";
import prisma from "@/utils/prisma";
import { drainPages } from "./paging";
import { createSlackChatReadClient } from "./slack-client";

export type MembershipCleanupCounts = {
  connections: number;
  expiredConnections: number;
  skippedConnectionIds: string[];
  conversations: number;
  messages: number;
  ownerIdsAdded: number;
  lastConnectionId: string | null;
};

/**
 * Removes stored Slack conversations and messages whose owner is not a member
 * of the conversation, checked with that person's own connection. A connection
 * whose token has expired has all its Slack rows removed; the next sync brings
 * back what the person can see.
 *
 * Conversations Slack confirms the owner is in also get the owner's own id in
 * their member list, so live messages keep arriving for them.
 *
 * Resumable: connections are handled in id order, and `afterConnectionId` picks
 * up after the last connection before any that was skipped, so a resumed run
 * tries the skipped ones again. With `dryRun` nothing is changed and only
 * counts are returned.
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
    skippedConnectionIds: [],
    conversations: 0,
    messages: 0,
    ownerIdsAdded: 0,
    lastConnectionId: input.afterConnectionId ?? null,
  };

  const allConnections = await prisma.chatReadConnection.findMany({
    where: { provider: ChatReadProvider.SLACK },
    select: {
      id: true,
      accessToken: true,
      refreshToken: true,
      expiresAt: true,
      providerUserId: true,
    },
  });
  const afterId = input.afterConnectionId;
  const connections = allConnections
    .filter((connection) => !afterId || connection.id > afterId)
    .sort((left, right) => (left.id < right.id ? -1 : 1));

  for (const connection of connections) {
    const membership = await listMemberConversationIds(connection, input);
    if (membership.status === "unknown") {
      counts.skippedConnectionIds.push(connection.id);
      continue;
    }
    const memberOf =
      membership.status === "members" ? membership.conversationIds : null;

    const stored = await prisma.chatReadConversation.findMany({
      where: { connectionId: connection.id },
      select: { id: true, providerConversationId: true, participantIds: true },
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

    const ownerId = connection.providerUserId;
    if (memberOf && ownerId) {
      const missingOwner = stored.filter(
        (conversation) =>
          memberOf.has(conversation.providerConversationId) &&
          !conversation.participantIds.includes(ownerId),
      );
      counts.ownerIdsAdded += missingOwner.length;
      if (!input.dryRun) {
        for (const conversation of missingOwner) {
          await prisma.chatReadConversation.update({
            where: { id: conversation.id },
            data: { participantIds: [...conversation.participantIds, ownerId] },
          });
        }
      }
    }

    if (counts.skippedConnectionIds.length === 0) {
      counts.lastConnectionId = connection.id;
    }
  }

  return counts;
}

const USAGE =
  "Usage: clean-chat-read-membership.ts [--dry-run] [--after <connectionId>]";

export function parseMembershipCleanupArgs(
  args: string[],
): { dryRun: boolean; afterConnectionId: string | null } | { usage: string } {
  const afterIndex = args.indexOf("--after");
  const afterValue = afterIndex >= 0 ? args[afterIndex + 1] : null;
  if (afterIndex >= 0 && (!afterValue || afterValue.startsWith("--"))) {
    return { usage: USAGE };
  }
  return {
    dryRun: args.includes("--dry-run"),
    afterConnectionId: afterValue ?? null,
  };
}

const SLACK_AUTH_ERRORS = [
  "invalid_auth",
  "token_revoked",
  "token_expired",
  "account_inactive",
];

/**
 * "expired" only when the token is definitely unusable and cannot be
 * refreshed; any other failure is "unknown" so nothing is deleted.
 */
async function listMemberConversationIds(
  connection: {
    accessToken: string | null;
    refreshToken: string | null;
    expiresAt: Date | null;
  },
  input: {
    logger: Logger;
    fetchImpl?: typeof fetch;
    sleep?: (ms: number) => Promise<void>;
  },
): Promise<
  | { status: "members"; conversationIds: Set<string> }
  | { status: "expired" }
  | { status: "unknown" }
> {
  const canRefresh = Boolean(connection.refreshToken);
  if (!connection.accessToken) {
    return canRefresh ? { status: "unknown" } : { status: "expired" };
  }
  if (connection.expiresAt && connection.expiresAt.getTime() < Date.now()) {
    return canRefresh ? { status: "unknown" } : { status: "expired" };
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
    return {
      status: "members",
      conversationIds: new Set(
        conversations
          .filter((conversation) => conversation.is_member !== false)
          .map((conversation) => conversation.id),
      ),
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    input.logger.warn("Slack membership check failed", { error: message });
    const authError = SLACK_AUTH_ERRORS.some((code) => message.includes(code));
    return authError && !canRefresh
      ? { status: "expired" }
      : { status: "unknown" };
  }
}

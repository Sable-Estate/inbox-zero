import type { ChatReadProvider } from "@/generated/prisma/enums";
import type { ChatReadConversationKind } from "@/generated/prisma/enums";
import type { Logger } from "@/utils/logger";
import prisma from "@/utils/prisma";
import { releaseTeamsSubscription } from "@/utils/user/release-mailbox";

/**
 * Every read in this module is scoped by `emailAccountId` and resolves the
 * caller's own `ChatReadConnection` first. A conversation or message id that
 * belongs to somebody else never resolves to their text — the account filter is
 * part of the WHERE clause, not a post-filter.
 */

export type StoredConversation = {
  id: string;
  provider: ChatReadProvider;
  workspaceName: string | null;
  providerConversationId: string;
  name: string | null;
  kind: ChatReadConversationKind;
  lastMessageAt: Date | null;
  unreadCount: number;
  syncError: string | null;
};

export type StoredMessage = {
  id: string;
  providerMessageId: string;
  senderId: string | null;
  senderName: string | null;
  sentAt: Date;
  text: string;
  permalink: string | null;
  threadId: string | null;
  isRead: boolean;
};

export type ChatReadSourceFilter = ChatReadProvider | "ALL";

export async function upsertChatReadConnection(input: {
  emailAccountId: string;
  provider: ChatReadProvider;
  workspaceId: string;
  workspaceName: string | null;
  providerUserId: string | null;
  accessToken: string;
  refreshToken: string | null;
  expiresAt: Date | null;
  scopes: string;
}): Promise<{ id: string }> {
  const connection = await prisma.chatReadConnection.upsert({
    where: {
      emailAccountId_provider: {
        emailAccountId: input.emailAccountId,
        provider: input.provider,
      },
    },
    // The bot's MessagingChannel row is never read or written here: this
    // upsert can only reach ChatReadConnection.
    update: {
      workspaceId: input.workspaceId,
      workspaceName: input.workspaceName,
      providerUserId: input.providerUserId,
      accessToken: input.accessToken,
      refreshToken: input.refreshToken,
      expiresAt: input.expiresAt,
      scopes: input.scopes,
      isConnected: true,
    },
    create: {
      emailAccountId: input.emailAccountId,
      provider: input.provider,
      workspaceId: input.workspaceId,
      workspaceName: input.workspaceName,
      providerUserId: input.providerUserId,
      accessToken: input.accessToken,
      refreshToken: input.refreshToken,
      expiresAt: input.expiresAt,
      scopes: input.scopes,
      isConnected: true,
    },
    select: { id: true },
  });
  return connection;
}

export async function upsertChatConversations(
  connectionId: string,
  conversations: Array<{
    providerConversationId: string;
    name: string | null;
    kind: ChatReadConversationKind;
    participantIds: string[];
    isOpen?: boolean;
  }>,
): Promise<string[]> {
  const ids: string[] = [];
  for (const conversation of conversations) {
    const row = await prisma.chatReadConversation.upsert({
      where: {
        connectionId_providerConversationId: {
          connectionId,
          providerConversationId: conversation.providerConversationId,
        },
      },
      update: {
        name: conversation.name,
        kind: conversation.kind,
        participantIds: conversation.participantIds,
        ...(conversation.isOpen === undefined
          ? {}
          : { isOpen: conversation.isOpen }),
      },
      create: {
        connectionId,
        providerConversationId: conversation.providerConversationId,
        name: conversation.name,
        kind: conversation.kind,
        participantIds: conversation.participantIds,
        isOpen: conversation.isOpen ?? false,
      },
      select: { id: true },
    });
    ids.push(row.id);
  }
  return ids;
}

export async function upsertChatMessages(input: {
  connectionId: string;
  conversationId: string;
  messages: Array<{
    providerMessageId: string;
    senderId: string | null;
    senderName: string | null;
    sentAt: Date;
    text: string;
    permalink: string | null;
    threadId: string | null;
  }>;
}): Promise<{ created: number; unchanged: number }> {
  let created = 0;
  let unchanged = 0;

  for (const message of input.messages) {
    const where = {
      connectionId_providerMessageId: {
        connectionId: input.connectionId,
        providerMessageId: message.providerMessageId,
      },
    };
    const { providerMessageId: _id, ...fields } = message;
    const update = { conversationId: input.conversationId, ...fields };

    // (connectionId, providerMessageId) is unique, so a re-sync or a duplicate
    // webhook lands as an update of the same row rather than a second copy.
    const existing = await prisma.chatReadMessage.findUnique({
      where,
      select: { id: true },
    });
    if (existing) {
      await prisma.chatReadMessage.update({ where, data: update });
      unchanged++;
      continue;
    }

    try {
      await prisma.chatReadMessage.create({
        data: {
          connectionId: input.connectionId,
          conversationId: input.conversationId,
          ...message,
        },
      });
      created++;
    } catch (error) {
      // A concurrent delivery created the row between the read and the write.
      if (!isUniqueConstraintError(error)) throw error;
      await prisma.chatReadMessage.update({ where, data: update });
      unchanged++;
    }
  }

  return { created, unchanged };
}

export async function recordConversationSync(input: {
  conversationId: string;
  syncCursor: string | null;
  lastMessageAt: Date | null;
  syncError?: string | null;
}): Promise<void> {
  await prisma.chatReadConversation.update({
    where: { id: input.conversationId },
    data: {
      ...(input.syncCursor === null ? {} : { syncCursor: input.syncCursor }),
      ...(input.lastMessageAt === null
        ? {}
        : { lastMessageAt: input.lastMessageAt }),
      syncedAt: new Date(),
      syncError: input.syncError ?? null,
    },
  });
}

export async function listChatConversations(input: {
  emailAccountId: string;
  source?: ChatReadSourceFilter;
}): Promise<StoredConversation[]> {
  const connections = await connectionsForAccount(
    input.emailAccountId,
    input.source,
  );
  if (connections.length === 0) return [];

  const rows = await prisma.chatReadConversation.findMany({
    where: { connectionId: { in: connections.map((c) => c.id) } },
    orderBy: { lastMessageAt: { sort: "desc", nulls: "last" } },
    include: {
      connection: { select: { provider: true, workspaceName: true } },
    },
  });

  return rows.map((row) => ({
    id: row.id,
    provider: row.connection.provider,
    workspaceName: row.connection.workspaceName,
    providerConversationId: row.providerConversationId,
    name: row.name,
    kind: row.kind,
    lastMessageAt: row.lastMessageAt,
    unreadCount: row.unreadCount,
    syncError: row.syncError,
  }));
}

/**
 * Messages for one conversation, resolved through the caller's account. A
 * conversation belonging to another account matches nothing, so the caller gets
 * an empty list rather than somebody else's text.
 */
export async function listChatMessages(input: {
  emailAccountId: string;
  conversationId: string;
  limit?: number;
}): Promise<{
  conversation: StoredConversation | null;
  messages: StoredMessage[];
}> {
  const conversation = await prisma.chatReadConversation.findFirst({
    where: {
      id: input.conversationId,
      connection: { emailAccountId: input.emailAccountId, isConnected: true },
    },
    include: {
      connection: { select: { provider: true, workspaceName: true } },
    },
  });
  if (!conversation) return { conversation: null, messages: [] };

  const rows = await prisma.chatReadMessage.findMany({
    where: { conversationId: conversation.id },
    orderBy: { sentAt: "asc" },
    take: input.limit ?? 200,
  });

  return {
    conversation: {
      id: conversation.id,
      provider: conversation.connection.provider,
      workspaceName: conversation.connection.workspaceName,
      providerConversationId: conversation.providerConversationId,
      name: conversation.name,
      kind: conversation.kind,
      lastMessageAt: conversation.lastMessageAt,
      unreadCount: conversation.unreadCount,
      syncError: conversation.syncError,
    },
    messages: rows.map(toStoredMessage),
  };
}

export async function markChatConversationRead(input: {
  emailAccountId: string;
  conversationId: string;
}): Promise<boolean> {
  const result = await prisma.chatReadMessage.updateMany({
    where: {
      isRead: false,
      conversationId: input.conversationId,
      connection: { emailAccountId: input.emailAccountId },
    },
    data: { isRead: true },
  });
  // Recount rather than zero, so a drifted counter is corrected and a message
  // that arrived meanwhile stays counted.
  const unreadCount = await prisma.chatReadMessage.count({
    where: { conversationId: input.conversationId, isRead: false },
  });
  await prisma.chatReadConversation.updateMany({
    where: {
      id: input.conversationId,
      connection: { emailAccountId: input.emailAccountId },
    },
    data: { unreadCount },
  });
  return result.count >= 0;
}

export type ChatReadSearchFilters = {
  emailAccountId: string;
  source?: ChatReadSourceFilter;
  person?: string;
  text?: string;
  from?: Date;
  to?: Date;
  limit?: number;
  signal?: AbortSignal;
};

export type ChatReadSearchHit = StoredMessage & {
  connectionId: string;
  conversationId: string;
  conversationName: string | null;
  provider: ChatReadProvider;
};

/** Backs the `search_chats` MCP tool. Account scoping is in the WHERE clause. */
export async function searchChatMessages(
  filters: ChatReadSearchFilters,
): Promise<ChatReadSearchHit[]> {
  filters.signal?.throwIfAborted();
  const connections = await connectionsForAccount(
    filters.emailAccountId,
    filters.source,
  );
  filters.signal?.throwIfAborted();
  if (connections.length === 0) return [];
  const providerByConnection = new Map(
    connections.map((connection) => [connection.id, connection.provider]),
  );

  const person = filters.person?.trim().toLowerCase();
  const text = filters.text?.trim();

  const rows = await prisma.chatReadMessage.findMany({
    where: {
      connectionId: { in: connections.map((connection) => connection.id) },
      ...(text ? { text: { contains: text, mode: "insensitive" } } : {}),
      ...(filters.from || filters.to
        ? {
            sentAt: {
              ...(filters.from ? { gte: filters.from } : {}),
              ...(filters.to ? { lte: filters.to } : {}),
            },
          }
        : {}),
      ...(person
        ? {
            OR: [
              { senderName: { contains: person, mode: "insensitive" } },
              { senderId: { contains: person, mode: "insensitive" } },
            ],
          }
        : {}),
    },
    orderBy: { sentAt: "desc" },
    take: filters.limit ?? 50,
    include: { conversation: { select: { id: true, name: true } } },
  });

  return rows.flatMap((row) => {
    const provider = providerByConnection.get(row.connectionId);
    if (!provider) return [];
    return [
      {
        ...toStoredMessage(row),
        connectionId: row.connectionId,
        conversationId: row.conversation.id,
        conversationName: row.conversation.name,
        provider,
      },
    ];
  });
}

/**
 * Disconnecting deletes the tokens and every stored conversation and message.
 * It never reads or writes `MessagingChannel`, so the notification bot's row
 * for the same person and the same workspace survives byte-for-byte.
 */
export async function disconnectChatReadConnection(input: {
  emailAccountId: string;
  provider: ChatReadProvider;
  logger: Logger;
}): Promise<{ removedMessages: number; removedConversations: number }> {
  if (input.provider === "TEAMS") {
    await releaseTeamsSubscription(input).catch((error) => {
      input.logger.error("Failed to release Teams subscription on disconnect", {
        error,
      });
    });
  }

  const connection = await prisma.chatReadConnection.findFirst({
    where: { emailAccountId: input.emailAccountId, provider: input.provider },
    select: { id: true },
  });
  if (!connection) return { removedMessages: 0, removedConversations: 0 };

  const messages = await prisma.chatReadMessage.deleteMany({
    where: { connectionId: connection.id },
  });
  const conversations = await prisma.chatReadConversation.deleteMany({
    where: { connectionId: connection.id },
  });
  await prisma.chatReadConnection.delete({ where: { id: connection.id } });

  return {
    removedMessages: messages.count,
    removedConversations: conversations.count,
  };
}

export async function findChatReadConnection(input: {
  emailAccountId: string;
  provider: ChatReadProvider;
}) {
  return prisma.chatReadConnection.findFirst({
    where: {
      emailAccountId: input.emailAccountId,
      provider: input.provider,
      isConnected: true,
    },
  });
}

/** Finds a connection by the workspace a webhook names, across accounts. */
export async function findChatReadConnectionsByWorkspace(input: {
  provider: ChatReadProvider;
  workspaceId: string;
}) {
  return prisma.chatReadConnection.findMany({
    where: {
      provider: input.provider,
      workspaceId: input.workspaceId,
      isConnected: true,
    },
  });
}

async function connectionsForAccount(
  emailAccountId: string,
  source: ChatReadSourceFilter = "ALL",
) {
  return prisma.chatReadConnection.findMany({
    where: {
      emailAccountId,
      isConnected: true,
      ...(source && source !== "ALL" ? { provider: source } : {}),
    },
    select: { id: true, provider: true },
  });
}

function toStoredMessage(row: {
  id: string;
  providerMessageId: string;
  senderId: string | null;
  senderName: string | null;
  sentAt: Date;
  text: string;
  permalink: string | null;
  threadId: string | null;
  isRead: boolean;
}): StoredMessage {
  return {
    id: row.id,
    providerMessageId: row.providerMessageId,
    senderId: row.senderId,
    senderName: row.senderName,
    sentAt: row.sentAt,
    text: row.text,
    permalink: row.permalink,
    threadId: row.threadId,
    isRead: row.isRead,
  };
}

function isUniqueConstraintError(error: unknown) {
  return (
    typeof error === "object" &&
    error !== null &&
    (error as { code?: unknown }).code === "P2002"
  );
}

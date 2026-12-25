import type { ChatReadProvider } from "@/generated/prisma/enums";
import type { ChatReadConversationKind } from "@/generated/prisma/enums";
import type { Logger } from "@/utils/logger";
import prisma from "@/utils/prisma";
import { releaseTeamsSubscription } from "@/utils/user/release-mailbox";
import {
  CHAT_READ_HISTORY_DAYS,
  CHAT_READ_MESSAGE_PAGE_DEFAULT,
  CHAT_READ_MESSAGE_PAGE_MAX,
} from "./constants";

/**
 * Every read in this module is scoped by `emailAccountId` and resolves the
 * caller's own `ChatReadConnection` first. A conversation or message id that
 * belongs to somebody else never resolves to their text — the account filter is
 * part of the WHERE clause, not a post-filter.
 */

export type StoredConversation = {
  id: string;
  provider: ChatReadProvider;
  workspaceId: string;
  workspaceName: string | null;
  providerConversationId: string;
  name: string | null;
  kind: ChatReadConversationKind;
  lastMessageAt: Date | null;
  unreadCount: number;
  syncError: string | null;
  webUrl: string | null;
};

/** A message's position, for paging to the page before it. Ties on `sentAt` are broken by `id`, so equal timestamps never lose a message. */
export type MessageCursor = { sentAt: Date; id: string };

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
    webUrl?: string | null;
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
        ...(conversation.webUrl === undefined
          ? {}
          : { webUrl: conversation.webUrl }),
      },
      create: {
        connectionId,
        providerConversationId: conversation.providerConversationId,
        name: conversation.name,
        kind: conversation.kind,
        participantIds: conversation.participantIds,
        isOpen: conversation.isOpen ?? false,
        webUrl: conversation.webUrl ?? null,
      },
      select: { id: true },
    });
    ids.push(row.id);
  }
  return ids;
}

export type UpsertableChatMessage = {
  providerMessageId: string;
  senderId: string | null;
  senderName: string | null;
  sentAt: Date;
  text: string;
  permalink: string | null;
  threadId: string | null;
  /**
   * Omitted when the caller has not computed a read state (existing callers).
   * On create this is the row's starting value; on update it is applied only
   * when `true`, so a resync or a redelivery can upgrade a message to read but
   * can never undo a local "mark as read" with an older provider timestamp.
   */
  isRead?: boolean;
};

export async function upsertChatMessages(input: {
  connectionId: string;
  conversationId: string;
  messages: UpsertableChatMessage[];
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
    const { providerMessageId: _id, isRead, ...fields } = message;
    const update = {
      conversationId: input.conversationId,
      ...fields,
      ...(isRead ? { isRead: true } : {}),
    };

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

/**
 * Sets the conversation's count to the unread messages stored for it. The row
 * lock is a statement of its own, so the count that follows sees every message
 * committed by whoever held the lock before; a single UPDATE would keep the
 * view it had when it started waiting.
 */
export async function recomputeUnreadCount(
  conversationId: string,
): Promise<void> {
  await prisma.$transaction([
    prisma.$queryRaw`
      SELECT "id" FROM "ChatReadConversation"
      WHERE "id" = ${conversationId} FOR NO KEY UPDATE
    `,
    prisma.$executeRaw`
      UPDATE "ChatReadConversation"
      SET "unreadCount" = (
        SELECT COUNT(*)::int FROM "ChatReadMessage"
        WHERE "conversationId" = ${conversationId} AND "isRead" = false
      )
      WHERE "id" = ${conversationId}
    `,
  ]);
}

/**
 * The name this connection has already stored for `senderId`, if any — used
 * so a live message only ever needs one `users.info` call per sender per
 * connection: the name it fetches becomes a stored message, which this finds
 * next time.
 */
export async function findRememberedSenderName(input: {
  connectionId: string;
  senderId: string;
}): Promise<string | null> {
  const rows = await prisma.chatReadMessage.findMany({
    where: { connectionId: input.connectionId, senderId: input.senderId },
    orderBy: { sentAt: "desc" },
    take: 20,
    select: { senderName: true },
  });
  const found = rows.find(
    (row: { senderName: string | null }) => row.senderName,
  );
  return found?.senderName ?? null;
}

/**
 * Records a sync attempt. `lastMessageAt`/`syncCursor` only ever move
 * forward, by one UPDATE whose WHERE clause carries the "is this actually
 * newer" check: two of these racing for the same conversation each evaluate
 * that condition against the row as it stands when they get the lock, not
 * against a value read earlier, so neither can overwrite the other's more
 * recent position with its own older one. `syncedAt`/`syncError`/
 * `pendingFetch` always move, in a separate statement, since nothing about
 * them needs to be forward-only.
 */
export async function recordConversationSync(input: {
  conversationId: string;
  syncCursor: string | null;
  lastMessageAt: Date | null;
  syncError?: string | null;
  pendingFetch?: boolean;
}): Promise<void> {
  await prisma.chatReadConversation.updateMany({
    where: { id: input.conversationId },
    data: {
      syncedAt: new Date(),
      syncError: input.syncError ?? null,
      ...(input.pendingFetch === undefined
        ? {}
        : { pendingFetch: input.pendingFetch }),
    },
  });

  if (input.lastMessageAt === null) return;

  await prisma.chatReadConversation.updateMany({
    where: {
      id: input.conversationId,
      OR: [
        { lastMessageAt: null },
        { lastMessageAt: { lt: input.lastMessageAt } },
      ],
    },
    data: {
      syncCursor: input.syncCursor,
      lastMessageAt: input.lastMessageAt,
    },
  });
}

/**
 * Marks that every message from `from` to `until` is stored. Both ends only
 * widen, so a later read can never shrink what an earlier one proved.
 */
export async function recordCompleteRead(input: {
  conversationId: string;
  from: Date;
  until: Date;
}): Promise<void> {
  await prisma.chatReadConversation.updateMany({
    where: {
      id: input.conversationId,
      OR: [{ readUntil: null }, { readUntil: { lt: input.until } }],
    },
    data: { readUntil: input.until },
  });
  await prisma.chatReadConversation.updateMany({
    where: {
      id: input.conversationId,
      OR: [{ readFrom: null }, { readFrom: { gt: input.from } }],
    },
    data: { readFrom: input.from },
  });
}

/**
 * Removes stored messages the provider no longer returns for a window it has
 * just been read in full. A reply is only judged when its thread was read
 * again, because Slack's history lists thread roots alone.
 */
export async function removeUnreturnedMessages(input: {
  conversationId: string;
  from: Date;
  until: Date;
  returnedProviderMessageIds: string[];
  rereadThreadIds: string[];
}): Promise<number> {
  const removed = await prisma.chatReadMessage.deleteMany({
    where: {
      conversationId: input.conversationId,
      sentAt: { gt: input.from, lte: input.until },
      providerMessageId: { notIn: input.returnedProviderMessageIds },
      OR: [{ threadId: null }, { threadId: { in: input.rereadThreadIds } }],
    },
  });
  return removed.count;
}

/** Removes messages the provider reported deleted. */
export async function removeMessagesByProviderId(input: {
  conversationId: string;
  providerMessageIds: string[];
}): Promise<void> {
  if (input.providerMessageIds.length === 0) return;
  await prisma.chatReadMessage.deleteMany({
    where: {
      conversationId: input.conversationId,
      providerMessageId: { in: input.providerMessageIds },
    },
  });
}

/**
 * Removes the connection's conversations, and their messages, that the
 * provider no longer lists for the person: they left them.
 */
export async function removeUnlistedConversations(input: {
  connectionId: string;
  listedConversationIds: string[];
}): Promise<number> {
  const where = {
    connectionId: input.connectionId,
    id: { notIn: input.listedConversationIds },
  };
  const gone = await prisma.chatReadConversation.findMany({
    where,
    select: { id: true },
  });
  if (gone.length === 0) return 0;
  const goneIds = gone.map((conversation: { id: string }) => conversation.id);
  await prisma.chatReadMessage.deleteMany({
    where: { conversationId: { in: goneIds } },
  });
  await prisma.chatReadConversation.deleteMany({
    where: { id: { in: goneIds } },
  });
  return goneIds.length;
}

/** Clears the "read this chat again" mark of a chat whose read failed, keeping its messages. */
export async function clearPendingFetch(input: {
  connectionId: string;
  providerConversationId: string;
}): Promise<void> {
  await prisma.chatReadConversation.updateMany({
    where: {
      connectionId: input.connectionId,
      providerConversationId: input.providerConversationId,
    },
    data: { pendingFetch: false },
  });
}

/** Removes one conversation the provider no longer lets the person read. */
export async function removeLeftConversation(input: {
  connectionId: string;
  providerConversationId: string;
}): Promise<void> {
  const conversation = await prisma.chatReadConversation.findFirst({
    where: {
      connectionId: input.connectionId,
      providerConversationId: input.providerConversationId,
    },
    select: { id: true },
  });
  if (!conversation) return;
  await prisma.chatReadMessage.deleteMany({
    where: { conversationId: conversation.id },
  });
  await prisma.chatReadConversation.deleteMany({
    where: { id: conversation.id },
  });
}

/**
 * Deletes every stored message older than the history window, recounts the
 * unread messages of the conversations it touched and drops those left empty.
 */
export async function purgeExpiredChatMessages(input: {
  now: number;
}): Promise<{ messages: number; conversations: number }> {
  const cutoff = new Date(input.now - CHAT_READ_HISTORY_DAYS * 86_400_000);
  const expired = await prisma.chatReadMessage.findMany({
    where: { sentAt: { lt: cutoff } },
    select: { conversationId: true },
  });
  if (expired.length === 0) return { messages: 0, conversations: 0 };

  const touched: string[] = [
    ...new Set<string>(
      expired.map((row: { conversationId: string }) => row.conversationId),
    ),
  ];
  const removed = await prisma.chatReadMessage.deleteMany({
    where: { sentAt: { lt: cutoff } },
  });

  let conversations = 0;
  for (const conversationId of touched) {
    const remaining = await prisma.chatReadMessage.findFirst({
      where: { conversationId },
      select: { id: true },
    });
    if (remaining) {
      await recomputeUnreadCount(conversationId);
      continue;
    }
    const dropped = await prisma.chatReadConversation.deleteMany({
      where: { id: conversationId, pendingFetch: false },
    });
    conversations += dropped.count;
  }
  return { messages: removed.count, conversations };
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
      connection: {
        select: { provider: true, workspaceId: true, workspaceName: true },
      },
    },
  });

  return rows.map((row) => toStoredConversation(row));
}

/**
 * Messages for one conversation, resolved through the caller's account. A
 * conversation belonging to another account matches nothing, so the caller
 * gets an empty list rather than somebody else's text.
 *
 * Returns the newest page in reading order (oldest-of-the-page first), plus
 * `hasMore` and the `nextBefore` cursor for the page before this one. `before`
 * pages strictly earlier than that position: ties on `sentAt` are broken by
 * `id`, so a page boundary that lands on several messages with the same
 * timestamp never skips or repeats one.
 */
export async function listChatMessages(input: {
  emailAccountId: string;
  conversationId: string;
  limit?: number;
  before?: MessageCursor;
}): Promise<{
  conversation: StoredConversation | null;
  messages: StoredMessage[];
  hasMore: boolean;
  nextBefore: MessageCursor | null;
}> {
  const conversation = await prisma.chatReadConversation.findFirst({
    where: {
      id: input.conversationId,
      connection: { emailAccountId: input.emailAccountId, isConnected: true },
    },
    include: {
      connection: {
        select: { provider: true, workspaceId: true, workspaceName: true },
      },
    },
  });
  if (!conversation) {
    return {
      conversation: null,
      messages: [],
      hasMore: false,
      nextBefore: null,
    };
  }

  const limit = Math.min(
    Math.max(input.limit ?? CHAT_READ_MESSAGE_PAGE_DEFAULT, 1),
    CHAT_READ_MESSAGE_PAGE_MAX,
  );
  const before = input.before;

  const rows = await prisma.chatReadMessage.findMany({
    where: {
      conversationId: conversation.id,
      ...(before
        ? {
            OR: [
              { sentAt: { lt: before.sentAt } },
              { sentAt: before.sentAt, id: { lt: before.id } },
            ],
          }
        : {}),
    },
    orderBy: [{ sentAt: "desc" }, { id: "desc" }],
    take: limit + 1,
  });

  const hasMore = rows.length > limit;
  const page = hasMore ? rows.slice(0, limit) : rows;
  const oldestOfPage = page.at(-1);

  return {
    conversation: toStoredConversation(conversation),
    // Newest-first for paging, reversed to reading order (oldest first) for display.
    messages: page.map(toStoredMessage).reverse(),
    hasMore,
    nextBefore:
      hasMore && oldestOfPage
        ? { sentAt: oldestOfPage.sentAt, id: oldestOfPage.id }
        : null,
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

function toStoredConversation(row: {
  id: string;
  providerConversationId: string;
  name: string | null;
  kind: ChatReadConversationKind;
  lastMessageAt: Date | null;
  unreadCount: number;
  syncError: string | null;
  webUrl: string | null;
  connection: {
    provider: ChatReadProvider;
    workspaceId: string;
    workspaceName: string | null;
  };
}): StoredConversation {
  return {
    id: row.id,
    provider: row.connection.provider,
    workspaceId: row.connection.workspaceId,
    workspaceName: row.connection.workspaceName,
    providerConversationId: row.providerConversationId,
    name: row.name,
    kind: row.kind,
    lastMessageAt: row.lastMessageAt,
    unreadCount: row.unreadCount,
    syncError: row.syncError,
    webUrl: row.webUrl,
  };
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

import type { ChatReadConversationKind } from "@/generated/prisma/enums";
import type { Logger } from "@/utils/logger";
import prisma from "@/utils/prisma";
import { CHAT_READ_HISTORY_DAYS, TEAMS_PAGE_SIZE } from "./constants";
import {
  callWithBackoff,
  ChatReadPageFailed,
  drainPages,
  type BackoffOptions,
} from "./paging";
import {
  createSlackChatReadClient,
  type SlackConversation,
  type SlackMessage,
} from "./slack-client";
import type {
  GraphChat,
  GraphChatMessage,
  TeamsChatReadClient,
} from "./teams-client";
import {
  recordConversationSync,
  upsertChatConversations,
  upsertChatMessages,
} from "./store";

export type ChatReadSyncResult = {
  conversations: number;
  messages: number;
  rateLimited: number;
  failedConversations: Array<{
    providerConversationId: string;
    reason: string;
  }>;
};

export type SyncDeps = {
  logger: Logger;
  /** Injectable so tests never wait on a real backoff. */
  sleep?: BackoffOptions["sleep"];
};

const emptyResult = (): ChatReadSyncResult => ({
  conversations: 0,
  messages: 0,
  rateLimited: 0,
  failedConversations: [],
});

function historyWindowStart(now = Date.now()): number {
  return Math.floor(
    (now - CHAT_READ_HISTORY_DAYS * 24 * 60 * 60 * 1000) / 1000,
  );
}

/**
 * First pass for one Slack connection: the last 30 days of every conversation
 * the user's token can list, paged and rate-limited. Threads with replies are
 * walked too, so a reply is never missing from a stored root message.
 */
export async function syncSlackChatRead(
  connection: {
    id: string;
    accessToken: string | null;
    workspaceId: string;
    providerUserId?: string | null;
  },
  deps: SyncDeps & { fetchImpl?: typeof fetch },
): Promise<ChatReadSyncResult> {
  const result = emptyResult();
  if (!connection.accessToken) {
    return {
      ...result,
      failedConversations: [
        { providerConversationId: "*", reason: "missing_access_token" },
      ],
    };
  }

  const client = createSlackChatReadClient({
    userToken: connection.accessToken,
    fetchImpl: deps.fetchImpl,
  });
  const backoff: BackoffOptions = {
    label: "slack-chat-read",
    logger: deps.logger,
    sleep: deps.sleep,
  };

  const userNames = await drainPages((cursor) => client.listUsers(cursor), {
    ...backoff,
    label: "slack-users.list",
  }).catch((error) => {
    deps.logger.warn("Slack chat read user list failed", {
      error: error instanceof Error ? error.message : String(error),
    });
    return [];
  });
  const nameById = new Map(
    userNames.map((user) => [
      user.id,
      user.profile?.display_name || user.real_name || user.name || user.id,
    ]),
  );

  // conversations.list also returns public channels the person has not joined.
  const conversations = (
    await drainPages((cursor) => client.listConversations(cursor), {
      ...backoff,
      label: "slack-conversations.list",
    })
  ).filter((conversation) => conversation.is_member !== false);

  const ids = await upsertChatConversations(
    connection.id,
    conversations.map((conversation) => ({
      providerConversationId: conversation.id,
      name: slackConversationName(conversation, nameById),
      kind: slackConversationKind(conversation),
      participantIds: slackParticipantIds(
        conversation,
        connection.providerUserId,
      ),
    })),
  );
  result.conversations = ids.length;

  const oldest = historyWindowStart();
  // Slack's `ts` is unique per channel, and a message is stored once per
  // connection, so the same id seen in two conversations is one stored row.
  const storedIds = new Set<string>();

  for (const [index, conversation] of conversations.entries()) {
    const conversationId = ids[index];
    try {
      const stored = await syncOneSlackConversation({
        client,
        connectionId: connection.id,
        conversationId,
        providerConversationId: conversation.id,
        oldest,
        nameById,
        backoff,
        result,
      });
      for (const providerMessageId of stored) storedIds.add(providerMessageId);
    } catch (error) {
      const reason =
        error instanceof ChatReadPageFailed
          ? error.cause instanceof Error
            ? error.cause.message
            : error.message
          : error instanceof Error
            ? error.message
            : "unknown";
      if (error instanceof ChatReadPageFailed) result.rateLimited += 1;
      result.failedConversations.push({
        providerConversationId: conversation.id,
        reason,
      });
      await recordConversationSync({
        conversationId,
        syncCursor: null,
        lastMessageAt: null,
        syncError: reason.slice(0, 200),
      });
      deps.logger.warn("Slack chat read conversation sync skipped", {
        providerConversationId: conversation.id,
      });
    }
  }

  result.messages = storedIds.size;

  await prisma.chatReadConnection.update({
    where: { id: connection.id },
    data: { lastSyncedAt: new Date() },
  });

  return result;
}

async function syncOneSlackConversation(input: {
  client: ReturnType<typeof createSlackChatReadClient>;
  connectionId: string;
  conversationId: string;
  providerConversationId: string;
  oldest: number;
  nameById: Map<string, string>;
  backoff: BackoffOptions;
  result: ChatReadSyncResult;
}): Promise<string[]> {
  const { client, providerConversationId } = input;

  const history = await drainPages(
    (cursor) =>
      client.readHistory({
        channel: providerConversationId,
        oldest: input.oldest,
        cursor,
      }),
    { ...input.backoff, label: "slack-conversations.history" },
  );

  const threaded = history.filter((message) => (message.reply_count ?? 0) > 0);
  const replies: SlackMessage[] = [];
  for (const root of threaded) {
    const thread = await drainPages(
      (cursor) =>
        client.readReplies({
          channel: providerConversationId,
          ts: root.ts,
          cursor,
        }),
      { ...input.backoff, label: "slack-conversations.replies" },
    ).catch((error) => {
      input.result.rateLimited += 1;
      throw error;
    });
    // The first reply is the root itself.
    replies.push(...thread.filter((message) => message.ts !== root.ts));
  }

  const all = [...history, ...replies];
  await upsertChatMessages({
    connectionId: input.connectionId,
    conversationId: input.conversationId,
    messages: all.map((message) =>
      toSlackStoredMessage(message, input.nameById),
    ),
  });

  const newest = all.reduce<Date | null>((latest, message) => {
    const sentAt = slackTimestamp(message.ts);
    return sentAt && (!latest || sentAt > latest) ? sentAt : latest;
  }, null);

  await recordConversationSync({
    conversationId: input.conversationId,
    syncCursor: all.length > 0 ? all[0].ts : null,
    lastMessageAt: newest,
  });

  return all.map((message) => message.ts);
}

/**
 * First pass for one Teams connection: the last 30 days of every 1:1 and group
 * chat, paged through `@odata.nextLink`. Channel messages are out of scope
 * because `ChannelMessage.Read.All` needs admin consent.
 */
export async function syncTeamsChatRead(
  connection: { id: string },
  client: TeamsChatReadClient,
  deps: SyncDeps,
): Promise<ChatReadSyncResult> {
  const result = emptyResult();
  const backoff: BackoffOptions = {
    label: "teams-chat-read",
    logger: deps.logger,
    sleep: deps.sleep,
  };
  const windowStart = new Date(
    Date.now() - CHAT_READ_HISTORY_DAYS * 86_400_000,
  );

  const chats = await drainGraphPages(
    (nextLink) => client.listChats(nextLink),
    backoff,
  );

  const ids = await upsertChatConversations(
    connection.id,
    chats.map((chat) => ({
      providerConversationId: chat.id,
      name: chat.topic ?? null,
      kind: teamsChatKind(chat),
      participantIds: (chat.members ?? [])
        .map((member) => member["teams:userId"] ?? member.userId)
        .filter((id): id is string => Boolean(id)),
    })),
  );
  result.conversations = ids.length;

  for (const [index, chat] of chats.entries()) {
    const conversationId = ids[index];
    try {
      const messages = await drainGraphPages(
        (nextLink) => client.listChatMessages(chat.id, nextLink),
        { ...backoff, label: "teams-chat-messages" },
      );

      const inWindow = messages.filter(
        (message) =>
          !message.deletedDateTime &&
          new Date(message.createdDateTime) >= windowStart,
      );

      const written = await upsertChatMessages({
        connectionId: connection.id,
        conversationId,
        messages: inWindow.map(toTeamsStoredMessage),
      });
      result.messages += written.created + written.unchanged;

      const newest = inWindow.reduce<Date | null>((latest, message) => {
        const sentAt = new Date(message.createdDateTime);
        return !latest || sentAt > latest ? sentAt : latest;
      }, null);

      await recordConversationSync({
        conversationId,
        syncCursor: newest ? newest.toISOString() : null,
        lastMessageAt: newest,
      });
    } catch (error) {
      const reason = error instanceof Error ? error.message : "unknown";
      if (error instanceof ChatReadPageFailed) result.rateLimited += 1;
      result.failedConversations.push({
        providerConversationId: chat.id,
        reason,
      });
      await recordConversationSync({
        conversationId,
        syncCursor: null,
        lastMessageAt: null,
        syncError: reason.slice(0, 200),
      });
      deps.logger.warn("Teams chat read conversation sync skipped", {
        providerConversationId: chat.id,
      });
    }
  }

  await prisma.chatReadConnection.update({
    where: { id: connection.id },
    data: { lastSyncedAt: new Date() },
  });

  return result;
}

/**
 * Stores one message that arrived live, from a Slack event or a Graph
 * notification. Idempotent through `(connectionId, providerMessageId)`, so a
 * duplicated delivery is an update, not a second row.
 */
export async function ingestLiveChatMessage(input: {
  connectionId: string;
  providerConversationId: string;
  message: {
    providerMessageId: string;
    senderId: string | null;
    senderName: string | null;
    sentAt: Date;
    text: string;
    permalink: string | null;
    threadId: string | null;
  };
  conversationName?: string | null;
  kind?: ChatReadConversationKind;
  participantIds?: string[];
  logger: Logger;
}): Promise<{ stored: boolean }> {
  const conversation = await prisma.chatReadConversation.findUnique({
    where: {
      connectionId_providerConversationId: {
        connectionId: input.connectionId,
        providerConversationId: input.providerConversationId,
      },
    },
    select: { id: true },
  });

  if (!conversation) {
    // A conversation the first sync never saw (a new channel, or one opened
    // after connect). Create it rather than dropping the message.
    const [created] = await upsertChatConversations(input.connectionId, [
      {
        providerConversationId: input.providerConversationId,
        name: input.conversationName ?? null,
        kind: input.kind ?? "DM",
        participantIds:
          input.participantIds ??
          (input.message.senderId ? [input.message.senderId] : []),
      },
    ]);
    if (!created) return { stored: false };
    return ingestIntoConversation({ ...input, conversationId: created });
  }

  return ingestIntoConversation({
    ...input,
    conversationId: conversation.id,
  });
}

async function ingestIntoConversation(input: {
  connectionId: string;
  conversationId: string;
  message: {
    providerMessageId: string;
    senderId: string | null;
    senderName: string | null;
    sentAt: Date;
    text: string;
    permalink: string | null;
    threadId: string | null;
  };
}): Promise<{ stored: boolean }> {
  const written = await upsertChatMessages({
    connectionId: input.connectionId,
    conversationId: input.conversationId,
    messages: [input.message],
  });
  await prisma.chatReadConversation.update({
    where: { id: input.conversationId },
    data: {
      lastMessageAt: input.message.sentAt,
      // Providers deliver at least once; a redelivery must not count again.
      ...(written.created > 0 ? { unreadCount: { increment: 1 } } : {}),
      syncCursor: input.message.sentAt.toISOString(),
    },
  });
  return { stored: true };
}

/**
 * A resync clears the connection's stored messages first, so no duplicates and
 * no orphaned text survive a provider-side rename or a changed window.
 */
export async function clearStoredChatMessages(connectionId: string) {
  return prisma.chatReadMessage.deleteMany({ where: { connectionId } });
}

async function drainGraphPages<T>(
  fetchPage: (nextLink: string | null) => Promise<{
    items: T[];
    nextLink: string | null;
  }>,
  backoff: BackoffOptions,
): Promise<T[]> {
  const items: T[] = [];
  let nextLink: string | null = null;
  for (;;) {
    const page = await callWithBackoff(() => fetchPage(nextLink), backoff);
    items.push(...page.items);
    if (!page.nextLink || page.nextLink === nextLink) return items;
    if (items.length > TEAMS_PAGE_SIZE * 200) return items;
    nextLink = page.nextLink;
  }
}

function slackConversationKind(
  conversation: SlackConversation,
): ChatReadConversationKind {
  if (conversation.is_im) return "DM";
  if (conversation.is_mpim) return "GROUP_DM";
  return "CHANNEL";
}

function slackParticipantIds(
  conversation: SlackConversation,
  ownUserId: string | null | undefined,
): string[] {
  // The person's own token listed this conversation, so they are in it.
  const ids = new Set([
    ...(conversation.members ?? []),
    ...(conversation.is_im && conversation.user ? [conversation.user] : []),
    ...(ownUserId ? [ownUserId] : []),
  ]);
  return [...ids];
}

function slackConversationName(
  conversation: SlackConversation,
  nameById: Map<string, string>,
): string | null {
  if (conversation.name) return conversation.name;
  if (conversation.is_im && conversation.user) {
    return nameById.get(conversation.user) ?? conversation.user;
  }
  if (conversation.is_mpim && conversation.members?.length) {
    return conversation.members
      .map((member) => nameById.get(member) ?? member)
      .join(", ");
  }
  return null;
}

function slackTimestamp(ts: string): Date | null {
  const seconds = Number.parseFloat(ts);
  return Number.isFinite(seconds) ? new Date(seconds * 1000) : null;
}

function toSlackStoredMessage(
  message: SlackMessage,
  nameById: Map<string, string>,
) {
  const senderId = message.user ?? null;
  return {
    providerMessageId: message.ts,
    senderId,
    senderName: senderId ? (nameById.get(senderId) ?? senderId) : null,
    sentAt: slackTimestamp(message.ts) ?? new Date(0),
    // Stored exactly as Slack returned it, mrkdwn and all. Attachments are
    // never downloaded; only their link would survive inside this text.
    text: message.text ?? "",
    permalink: null,
    threadId:
      message.thread_ts && message.thread_ts !== message.ts
        ? message.thread_ts
        : null,
  };
}

function teamsChatKind(chat: GraphChat): ChatReadConversationKind {
  if (chat.chatType === "oneOnOne") return "DM";
  return "GROUP_DM";
}

function toTeamsStoredMessage(message: GraphChatMessage) {
  return {
    providerMessageId: message.id,
    senderId: message.from?.user?.id ?? null,
    senderName: message.from?.user?.displayName ?? null,
    sentAt: new Date(message.createdDateTime),
    text: stripTeamsHtml(message.body?.content ?? ""),
    permalink: message.webUrl ?? null,
    threadId: message.replyToId ?? null,
  };
}

/** Graph returns HTML for chat bodies; the inbox stores and shows plain text. */
function stripTeamsHtml(html: string): string {
  return html
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(p|div|li)>/gi, "\n")
    .replace(/<[^>]+>/g, "")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&nbsp;/g, " ")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

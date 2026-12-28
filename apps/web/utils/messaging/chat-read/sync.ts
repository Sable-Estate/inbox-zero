import { setTimeout as sleep } from "node:timers/promises";
import type { ChatReadConversationKind } from "@/generated/prisma/enums";
import type { Logger } from "@/utils/logger";
import prisma from "@/utils/prisma";
import {
  CHAT_READ_ACTIVE_DAYS,
  CHAT_READ_HISTORY_DAYS,
  CHAT_READ_IDLE_REREAD_MS,
  CHAT_READ_OVERLAP_MS,
  TEAMS_PAGE_SIZE,
} from "./constants";
import {
  takeSlackHistoryCall,
  takeSlackRepliesCall,
} from "./slack-history-budget";
import {
  callWithBackoff,
  ChatReadLeaseLost,
  ChatReadDeadline,
  ChatReadPageFailed,
  drainPages,
  type BackoffOptions,
} from "./paging";
import {
  createSlackChatReadClient,
  type SlackConversation,
  type SlackMessage,
} from "./slack-client";
import { GraphRequestError } from "./teams-client";
import type {
  GraphChat,
  GraphChatMessage,
  TeamsChatReadClient,
} from "./teams-client";
import {
  getStoredThreadStats,
  recomputeUnreadCount,
  recordCompleteRead,
  clearPendingFetch,
  removeLeftConversation,
  removeMessagesByProviderId,
  listStoredConversationIds,
  removeUnlistedConversations,
  removeUnreturnedMessages,
  recordConversationSync,
  upsertChatConversations,
  upsertChatMessages,
  type UpsertableChatMessage,
} from "./store";

export type ChatReadSyncResult = {
  conversations: number;
  messages: number;
  rateLimited: number;
  failedConversations: Array<{
    providerConversationId: string;
    reason: string;
  }>;
  /** Why the pass ended before the last conversation; `null` when it did not. */
  stopped: "deadline" | "lease_lost" | null;
};

export type SyncDeps = {
  logger: Logger;
  /** Injectable so tests never wait on a real backoff. */
  sleep?: BackoffOptions["sleep"];
  now?: () => number;
  /** A scheduled run's end: no conversation starts after it, and a wait that would pass it stops the connection. */
  deadlineAt?: number;
  /** Renews the connection's lease; `false` means another run took it, so this one stops. */
  keepLease?: () => Promise<boolean>;
  /** The Sync button and the first read after linking: they read every conversation and go first in the history budget. */
  priority?: boolean;
};

const emptyResult = (): ChatReadSyncResult => ({
  conversations: 0,
  messages: 0,
  rateLimited: 0,
  failedConversations: [],
  stopped: null,
});

/**
 * The person's own message is always read; otherwise read iff it is no newer
 * than the provider's own last-read marker. When the provider gives no
 * marker at all, history from before the connection was linked counts as
 * read, so a message that arrives after linking with no marker is unread.
 */
function computeMessageIsRead(input: {
  senderId: string | null;
  ownerId: string | null | undefined;
  sentAt: Date;
  lastReadAt: Date | null;
  linkedAt: Date;
}): boolean {
  if (input.ownerId && input.senderId === input.ownerId) return true;
  if (input.lastReadAt) return input.sentAt <= input.lastReadAt;
  return input.sentAt < input.linkedAt;
}

/** A read starts 24 hours before the last complete one, or 30 days back when there was none. */
function readSince(readUntil: Date | null, now: number): number {
  const windowStart = now - CHAT_READ_HISTORY_DAYS * 86_400_000;
  if (!readUntil) return windowStart;
  return Math.max(readUntil.getTime() - CHAT_READ_OVERLAP_MS, windowStart);
}

/**
 * Never read ones first, then those with a message in the last 7 days, then
 * the others once a day; each group with the longest-unread first. A run that
 * stopped early leaves the rest at the front for the next one.
 */
function orderConversationsToRead<
  T extends {
    state:
      | {
          readUntil: Date | null;
          lastMessageAt: Date | null;
          syncedAt: Date | null;
        }
      | undefined;
  },
>(input: { items: T[]; now: number; includeAll: boolean }): T[] {
  const activeSince = input.now - CHAT_READ_ACTIVE_DAYS * 86_400_000;
  const syncedAt = (item: T) => item.state?.syncedAt?.getTime() ?? 0;
  const group = (item: T) => {
    if (!item.state?.readUntil) return 0;
    const lastMessageAt = item.state.lastMessageAt?.getTime() ?? 0;
    return lastMessageAt >= activeSince ? 1 : 2;
  };
  return input.items
    .filter(
      (item) =>
        group(item) < 2 ||
        input.includeAll ||
        syncedAt(item) < input.now - CHAT_READ_IDLE_REREAD_MS,
    )
    .sort((a, b) => group(a) - group(b) || syncedAt(a) - syncedAt(b));
}

/** Graph's "never read" sentinel for `viewpoint.lastMessageReadDateTime`. */
const GRAPH_EPOCH = "0001-01-01T00:00:00Z";

function parseGraphLastRead(value: string | null | undefined): Date | null {
  if (!value || value === GRAPH_EPOCH) return null;
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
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
    createdAt: Date;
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
  const now = deps.now ?? Date.now;
  const wait = deps.sleep ?? ((ms: number) => sleep(ms));
  const keepAlive = async () => {
    if (deps.keepLease && !(await deps.keepLease())) {
      throw new ChatReadLeaseLost();
    }
  };
  const backoff: BackoffOptions = {
    label: "slack-chat-read",
    logger: deps.logger,
    sleep: wait,
    now,
    deadlineAt: deps.deadlineAt,
    keepAlive,
  };

  try {
    await readSlackConversations();
  } catch (error) {
    if (error instanceof ChatReadLeaseLost) result.stopped = "lease_lost";
    else if (error instanceof ChatReadDeadline) result.stopped = "deadline";
    else throw error;
  }
  if (result.stopped === null) {
    await prisma.chatReadConnection.update({
      where: { id: connection.id },
      data: { lastSyncedAt: new Date(now()) },
    });
  }
  return result;

  async function readSlackConversations() {
    const userNames = await drainPages((cursor) => client.listUsers(cursor), {
      ...backoff,
      label: "slack-users.list",
    }).catch((error) => {
      if (
        error instanceof ChatReadDeadline ||
        error instanceof ChatReadLeaseLost
      ) {
        throw error;
      }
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

    const storedBeforeList = await listStoredConversationIds(connection.id);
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
    await keepAlive();
    await removeUnlistedConversations({
      connectionId: connection.id,
      listedConversationIds: ids,
      storedBeforeList,
      // drainPages returns only after the last page, or throws.
      listComplete: true,
    });

    const states = await prisma.chatReadConversation.findMany({
      where: { id: { in: ids } },
      select: {
        id: true,
        readUntil: true,
        lastMessageAt: true,
        syncedAt: true,
      },
    });
    const queue = orderConversationsToRead({
      items: conversations.map((conversation, index) => ({
        conversation,
        conversationId: ids[index],
        state: states.find((state) => state.id === ids[index]),
      })),
      now: now(),
      includeAll: deps.priority === true,
    });
    // Slack's `ts` is unique per channel, and a message is stored once per
    // connection, so the same id seen in two conversations is one stored row.
    const storedIds = new Set<string>();

    for (const { conversation, conversationId, state } of queue) {
      if (deps.deadlineAt !== undefined && now() >= deps.deadlineAt) {
        result.stopped = "deadline";
        break;
      }
      await keepAlive();
      const readStartedAt = now();
      const since = readSince(state?.readUntil ?? null, readStartedAt);
      try {
        const stored = await syncOneSlackConversation({
          client,
          connectionId: connection.id,
          conversationId,
          providerConversationId: conversation.id,
          since,
          readStartedAt,
          workspaceId: connection.workspaceId,
          deps,
          nameById,
          ownerId: connection.providerUserId,
          linkedAt: connection.createdAt,
          backoff,
          result,
        });
        for (const providerMessageId of stored)
          storedIds.add(providerMessageId);
      } catch (error) {
        if (
          error instanceof ChatReadDeadline ||
          error instanceof ChatReadLeaseLost
        ) {
          throw error;
        }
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
  }
}

async function syncOneSlackConversation(input: {
  client: ReturnType<typeof createSlackChatReadClient>;
  connectionId: string;
  conversationId: string;
  providerConversationId: string;
  /** The last complete read minus 24 hours, or 30 days back: a thread with a newer reply is read again. */
  since: number;
  readStartedAt: number;
  workspaceId: string;
  deps: SyncDeps & { priority?: boolean };
  nameById: Map<string, string>;
  ownerId: string | null | undefined;
  linkedAt: Date;
  backoff: BackoffOptions;
  result: ChatReadSyncResult;
}): Promise<string[]> {
  const { client, providerConversationId, deps } = input;
  // Slack lists only the first message of a thread, so every read asks for the
  // whole 30 days; a thread that began before them is not seen at all.
  const historyStart =
    input.readStartedAt - CHAT_READ_HISTORY_DAYS * 86_400_000;

  const history = await drainPages(
    async (cursor) => {
      await takeSlackHistoryCall({
        workspaceId: input.workspaceId,
        background: deps.priority !== true,
        now: input.backoff.now ?? Date.now,
        sleep: deps.sleep ?? ((ms) => sleep(ms)),
        deadlineAt: deps.deadlineAt,
        keepAlive: input.backoff.keepAlive,
      });
      return client.readHistory({
        channel: providerConversationId,
        oldest: Math.floor(historyStart / 1000),
        cursor,
      });
    },
    { ...input.backoff, label: "slack-conversations.history" },
  );

  const storedThreads = await getStoredThreadStats(input.conversationId);
  const threaded = history.filter((message) =>
    threadNeedsReread(message, storedThreads.get(message.ts), input.since),
  );
  const replies: SlackMessage[] = [];
  for (const root of threaded) {
    const thread = await drainPages(
      async (cursor) => {
        await takeSlackRepliesCall({
          workspaceId: input.workspaceId,
          background: deps.priority !== true,
          now: input.backoff.now ?? Date.now,
          sleep: deps.sleep ?? ((ms) => sleep(ms)),
          deadlineAt: deps.deadlineAt,
          keepAlive: input.backoff.keepAlive,
        });
        return client.readReplies({
          channel: providerConversationId,
          ts: root.ts,
          cursor,
        });
      },
      { ...input.backoff, label: "slack-conversations.replies" },
    ).catch((error) => {
      if (error instanceof ChatReadPageFailed) input.result.rateLimited += 1;
      throw error;
    });
    // The first reply is the root itself.
    replies.push(...thread.filter((message) => message.ts !== root.ts));
  }

  const lastReadTs = await callWithBackoff(
    () => client.getLastRead(providerConversationId),
    { ...input.backoff, label: "slack-conversations.info" },
  ).catch((error) => {
    if (
      error instanceof ChatReadDeadline ||
      error instanceof ChatReadLeaseLost
    ) {
      throw error;
    }
    return null;
  });
  const lastReadAt = lastReadTs ? slackTimestamp(lastReadTs) : null;

  const all = [...history, ...replies];
  await input.backoff.keepAlive?.();
  await upsertChatMessages({
    connectionId: input.connectionId,
    conversationId: input.conversationId,
    messages: all.map((message) =>
      toSlackStoredMessage(message, {
        nameById: input.nameById,
        ownerId: input.ownerId,
        lastReadAt,
        linkedAt: input.linkedAt,
      }),
    ),
  });
  await recomputeUnreadCount(input.conversationId);

  const newest = all.reduce<Date | null>((latest, message) => {
    const sentAt = slackTimestamp(message.ts);
    return sentAt && (!latest || sentAt > latest) ? sentAt : latest;
  }, null);

  await recordConversationSync({
    conversationId: input.conversationId,
    syncCursor: all.length > 0 ? all[0].ts : null,
    lastMessageAt: newest,
  });
  const from = new Date(historyStart);
  const until = new Date(input.readStartedAt);
  await input.backoff.keepAlive?.();
  await removeUnreturnedMessages({
    conversationId: input.conversationId,
    from,
    until,
    returnedProviderMessageIds: all.map((message) => message.ts),
    rereadThreadIds: threaded.map((root) => root.ts),
  });
  await recomputeUnreadCount(input.conversationId);
  await recordCompleteRead({
    conversationId: input.conversationId,
    from,
    until,
  });

  return all.map((message) => message.ts);
}

/**
 * First pass for one Teams connection: the last 30 days of every 1:1 and group
 * chat, paged through `@odata.nextLink`. Channel messages are out of scope
 * because `ChannelMessage.Read.All` needs admin consent.
 */
export async function syncTeamsChatRead(
  connection: {
    id: string;
    providerUserId?: string | null;
    createdAt: Date;
  },
  client: TeamsChatReadClient,
  deps: SyncDeps & {
    /** Read only these chats (a marked conversation), without listing the others. */
    onlyProviderConversationIds?: string[];
  },
): Promise<ChatReadSyncResult> {
  const result = emptyResult();
  const clock = deps.now ?? Date.now;
  const backoff: BackoffOptions = {
    label: "teams-chat-read",
    logger: deps.logger,
    sleep: deps.sleep,
    now: clock,
    deadlineAt: deps.deadlineAt,
    keepAlive: async () => {
      if (deps.keepLease && !(await deps.keepLease())) {
        throw new ChatReadLeaseLost();
      }
    },
  };
  const readStartedAt = clock();
  const windowStart = new Date(
    readStartedAt - CHAT_READ_HISTORY_DAYS * 86_400_000,
  );
  const only = deps.onlyProviderConversationIds;

  try {
    await readTeamsChats();
  } catch (error) {
    if (error instanceof ChatReadLeaseLost) result.stopped = "lease_lost";
    else if (error instanceof ChatReadDeadline) result.stopped = "deadline";
    else throw error;
  }
  if (only || result.stopped) return result;

  await prisma.chatReadConnection.update({
    where: { id: connection.id },
    data: { lastSyncedAt: new Date(clock()) },
  });

  return result;

  async function readTeamsChats() {
    const storedBeforeList = only
      ? []
      : await listStoredConversationIds(connection.id);
    const listed = only
      ? {
          items: await getMarkedChats({
            connectionId: connection.id,
            client,
            ids: only,
            backoff,
            result,
          }),
          complete: false,
        }
      : await drainGraphPages(
          (nextLink) => client.listChats(nextLink),
          backoff,
        );
    const chats = listed.items;

    const ids = await upsertChatConversations(
      connection.id,
      chats.map((chat) => ({
        providerConversationId: chat.id,
        name: chat.topic ?? null,
        kind: teamsChatKind(chat),
        participantIds: (chat.members ?? [])
          .map((member) => member["teams:userId"] ?? member.userId)
          .filter((id): id is string => Boolean(id)),
        webUrl: chat.webUrl ?? null,
      })),
    );
    result.conversations = ids.length;
    if (!only) {
      await removeUnlistedConversations({
        connectionId: connection.id,
        listedConversationIds: ids,
        storedBeforeList,
        listComplete: listed.complete,
      });
    }
    const states = await prisma.chatReadConversation.findMany({
      where: { id: { in: ids } },
      select: { id: true, readUntil: true },
    });

    for (const [index, chat] of chats.entries()) {
      if (deps.deadlineAt !== undefined && clock() >= deps.deadlineAt) {
        result.stopped = "deadline";
        break;
      }
      const conversationId = ids[index];
      const lastReadAt = parseGraphLastRead(
        chat.viewpoint?.lastMessageReadDateTime,
      );
      const since = readSince(
        states.find((state) => state.id === conversationId)?.readUntil ?? null,
        readStartedAt,
      );
      try {
        const { items: messages, complete } = await drainGraphMessages(
          (nextLink) =>
            client.listChatMessages(chat.id, nextLink, new Date(since)),
          { ...backoff, label: "teams-chat-messages" },
          since,
        );

        const inWindow = messages.filter(
          (message) =>
            !message.deletedDateTime &&
            new Date(message.createdDateTime) >= windowStart,
        );

        await removeMessagesByProviderId({
          conversationId,
          providerMessageIds: messages
            .filter((message) => message.deletedDateTime)
            .map((message) => message.id),
        });

        const written = await upsertChatMessages({
          connectionId: connection.id,
          conversationId,
          messages: inWindow.map((message) =>
            toTeamsStoredMessage(message, {
              ownerId: connection.providerUserId,
              lastReadAt,
              linkedAt: connection.createdAt,
            }),
          ),
        });
        result.messages += written.created + written.unchanged;
        await recomputeUnreadCount(conversationId);

        const newest = inWindow.reduce<Date | null>((latest, message) => {
          const sentAt = new Date(message.createdDateTime);
          return !latest || sentAt > latest ? sentAt : latest;
        }, null);

        await recordConversationSync({
          conversationId,
          syncCursor: newest ? newest.toISOString() : null,
          lastMessageAt: newest,
          pendingFetch: false,
        });
        if (complete) {
          await recordCompleteRead({
            conversationId,
            from: new Date(since),
            until: new Date(readStartedAt),
          });
        }
      } catch (error) {
        if (
          error instanceof ChatReadDeadline ||
          error instanceof ChatReadLeaseLost
        ) {
          throw error;
        }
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
  }
}

/**
 * Stores one message that arrived live, from a Slack event or a Graph
 * notification. Idempotent through `(connectionId, providerMessageId)`, so a
 * duplicated delivery is an update, not a second row.
 */
export async function ingestLiveChatMessage(input: {
  connectionId: string;
  providerConversationId: string;
  message: UpsertableChatMessage;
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
  message: UpsertableChatMessage;
}): Promise<{ stored: boolean }> {
  await upsertChatMessages({
    connectionId: input.connectionId,
    conversationId: input.conversationId,
    messages: [input.message],
  });
  // `recordConversationSync` only moves lastMessageAt/syncCursor forward, so
  // a late delivery of an old message can never pull the conversation's
  // position backward; `recomputeUnreadCount` counts what is actually
  // unread, so a redelivery is never counted twice.
  await recordConversationSync({
    conversationId: input.conversationId,
    syncCursor: input.message.sentAt.toISOString(),
    lastMessageAt: input.message.sentAt,
  });
  await recomputeUnreadCount(input.conversationId);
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
): Promise<{ items: T[]; complete: boolean }> {
  const items: T[] = [];
  let nextLink: string | null = null;
  for (;;) {
    const page = await callWithBackoff(() => fetchPage(nextLink), backoff);
    items.push(...page.items);
    if (!page.nextLink || page.nextLink === nextLink) {
      return { items, complete: true };
    }
    if (items.length > TEAMS_PAGE_SIZE * 200) return { items, complete: false };
    nextLink = page.nextLink;
  }
}

/**
 * Reads one chat's messages newest change first and stops at the window: a
 * page proves the window is complete when it has no next page or its last
 * (oldest-changed) message changed before `sinceMs`. Hitting the page cap
 * first means the window is not proven, so the read is not recorded complete.
 */
async function drainGraphMessages(
  fetchPage: (nextLink: string | null) => Promise<{
    items: GraphChatMessage[];
    nextLink: string | null;
  }>,
  backoff: BackoffOptions,
  sinceMs: number,
): Promise<{ items: GraphChatMessage[]; complete: boolean }> {
  const items: GraphChatMessage[] = [];
  let nextLink: string | null = null;
  for (;;) {
    const page = await callWithBackoff(() => fetchPage(nextLink), backoff);
    items.push(...page.items);
    const last = page.items.at(-1);
    const lastChangedAt = last
      ? new Date(last.lastModifiedDateTime ?? last.createdDateTime).getTime()
      : null;
    if (lastChangedAt !== null && lastChangedAt < sinceMs) {
      return { items, complete: true };
    }
    if (!page.nextLink || page.nextLink === nextLink) {
      return { items, complete: true };
    }
    if (items.length > TEAMS_PAGE_SIZE * 200) return { items, complete: false };
    nextLink = page.nextLink;
  }
}

async function getMarkedChats(input: {
  connectionId: string;
  client: TeamsChatReadClient;
  ids: string[];
  backoff: BackoffOptions;
  result: ChatReadSyncResult;
}): Promise<GraphChat[]> {
  const chats: GraphChat[] = [];
  for (const id of input.ids) {
    try {
      chats.push(
        await callWithBackoff(() => input.client.getChat(id), input.backoff),
      );
    } catch (error) {
      if (
        error instanceof ChatReadDeadline ||
        error instanceof ChatReadLeaseLost
      ) {
        throw error;
      }
      const reason = error instanceof Error ? error.message : "unknown";
      // Only a 404 says the chat is gone; a 403 also comes from a missing
      // consent or a sign-in policy, so it is a failed read and nothing is
      // deleted. A complete chat list decides later whether the person left.
      if (error instanceof GraphRequestError && error.status === 404) {
        await removeLeftConversation({
          connectionId: input.connectionId,
          providerConversationId: id,
        });
        continue;
      }
      // The mark stands for a change not yet read: only a refusal that lasts
      // forgets it. A timeout, a 429, a 5xx or a network error is tried again.
      if (isLastingRefusal(error)) {
        await clearPendingFetch({
          connectionId: input.connectionId,
          providerConversationId: id,
        });
      }
      input.result.failedConversations.push({
        providerConversationId: id,
        reason,
      });
    }
  }
  return chats;
}

function isLastingRefusal(error: unknown): boolean {
  return (
    error instanceof GraphRequestError &&
    error.status >= 400 &&
    error.status < 500 &&
    error.status !== 408 &&
    error.status !== 429
  );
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

/**
 * A thread is read again when its latest reply is newer than `since`, or when
 * what is stored differs from what Slack says: more stored replies than
 * `reply_count` (a reply was removed, also the only one), or a newest stored
 * reply that is not `latest_reply`. Fewer stored replies with the newest one
 * matching is left alone, so a reply that is never stored does not make the
 * thread be read in every run.
 */
function threadNeedsReread(
  root: SlackMessage,
  stored: { replies: number; newestSentAt: Date | null } | undefined,
  since: number,
): boolean {
  const replyCount = root.reply_count ?? 0;
  const latest = root.latest_reply ? slackTimestamp(root.latest_reply) : null;
  if (latest && latest.getTime() > since) return true;
  if ((stored?.replies ?? 0) > replyCount) return true;
  if (replyCount === 0) return false;
  if (!latest) return true;
  return stored?.newestSentAt?.getTime() !== latest.getTime();
}

function slackTimestamp(ts: string): Date | null {
  const seconds = Number.parseFloat(ts);
  return Number.isFinite(seconds) ? new Date(seconds * 1000) : null;
}

function toSlackStoredMessage(
  message: SlackMessage,
  input: {
    nameById: Map<string, string>;
    ownerId: string | null | undefined;
    lastReadAt: Date | null;
    linkedAt: Date;
  },
): UpsertableChatMessage {
  const senderId = message.user ?? null;
  const sentAt = slackTimestamp(message.ts) ?? new Date(0);
  return {
    providerMessageId: message.ts,
    senderId,
    senderName: senderId ? (input.nameById.get(senderId) ?? senderId) : null,
    sentAt,
    // Stored exactly as Slack returned it, mrkdwn and all. Attachments are
    // never downloaded; only their link would survive inside this text.
    text: message.text ?? "",
    permalink: null,
    threadId:
      message.thread_ts && message.thread_ts !== message.ts
        ? message.thread_ts
        : null,
    isRead: computeMessageIsRead({
      senderId,
      ownerId: input.ownerId,
      sentAt,
      lastReadAt: input.lastReadAt,
      linkedAt: input.linkedAt,
    }),
  };
}

function teamsChatKind(chat: GraphChat): ChatReadConversationKind {
  if (chat.chatType === "oneOnOne") return "DM";
  return "GROUP_DM";
}

function toTeamsStoredMessage(
  message: GraphChatMessage,
  input: {
    ownerId: string | null | undefined;
    lastReadAt: Date | null;
    linkedAt: Date;
  },
): UpsertableChatMessage {
  const senderId = message.from?.user?.id ?? null;
  const sentAt = new Date(message.createdDateTime);
  return {
    providerMessageId: message.id,
    senderId,
    senderName: message.from?.user?.displayName ?? null,
    sentAt,
    text: stripTeamsHtml(message.body?.content ?? ""),
    permalink: message.webUrl ?? null,
    threadId: message.replyToId ?? null,
    isRead: computeMessageIsRead({
      senderId,
      ownerId: input.ownerId,
      sentAt,
      lastReadAt: input.lastReadAt,
      linkedAt: input.linkedAt,
    }),
  };
}

/** Graph returns HTML for chat bodies; the inbox stores and shows plain text. */
export function stripTeamsHtml(html: string): string {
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

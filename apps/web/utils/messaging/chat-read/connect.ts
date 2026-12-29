import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { ChatReadProvider } from "@/generated/prisma/enums";
import type { Logger } from "@/utils/logger";
import prisma from "@/utils/prisma";
import {
  CHAT_READ_CONNECTION_INTERVAL_MS,
  TEAMS_POLL_FALLBACK_MINUTES,
  TEAMS_SUBSCRIPTION_RENEWAL_WINDOW_MINUTES,
} from "./constants";
import {
  releaseChatReadLease,
  takeChatReadLease,
  waitForChatReadLease,
} from "./lease";
import { chatReadTeamsNotificationUrl, getTeamsChatReadConfig } from "./config";
import {
  syncSlackChatRead,
  syncTeamsChatRead,
  type ChatReadSyncResult,
} from "./sync";
import { createTeamsClientForConnection } from "./teams-token";
import {
  createTeamsChatSubscriptions,
  findTeamsConnectionsNeedingPendingFetch,
  findTeamsConnectionsNeedingPolling,
  subscriptionNeedsRenewal,
} from "./webhooks";

/**
 * First pass after connect: the last 30 days per conversation. For Teams the
 * notification subscriptions are created afterwards, because a subscription
 * names a chat the sync has just discovered.
 */
export async function runChatReadFirstSync(input: {
  connectionId: string;
  provider: ChatReadProvider;
  logger: Logger;
  clock?: {
    now: () => number;
    sleep: (ms: number) => Promise<void>;
    fetchImpl?: typeof fetch;
  };
}): Promise<ChatReadSyncResult | null> {
  const connection = await prisma.chatReadConnection.findUnique({
    where: { id: input.connectionId },
  });
  if (!connection?.isConnected) return null;

  if (connection.provider === ChatReadProvider.SLACK) {
    const owner = randomUUID();
    const now = input.clock?.now ?? Date.now;
    const wait = input.clock?.sleep ?? ((ms: number) => sleep(ms));
    const gotLease = await waitForChatReadLease({
      connectionId: connection.id,
      owner,
      now,
      sleep: wait,
    });
    if (!gotLease) {
      input.logger.warn("Slack chat read first sync skipped, lease busy", {
        connectionId: connection.id,
      });
      return { ...busyResult, stopped: "lease_lost" };
    }
    try {
      const result = await syncSlackChatRead(slackConnection(connection), {
        logger: input.logger,
        priority: true,
        now,
        sleep: wait,
        fetchImpl: input.clock?.fetchImpl,
        keepLease: () =>
          takeChatReadLease({ connectionId: connection.id, owner, now: now() }),
      });
      input.logger.info("Slack chat read first sync finished", {
        connectionId: connection.id,
        conversations: result.conversations,
        messages: result.messages,
        rateLimited: result.rateLimited,
        failedConversations: result.failedConversations.length,
      });
      return result;
    } finally {
      await releaseChatReadLease({ connectionId: connection.id, owner });
    }
  }

  const client = await createTeamsClientForConnection(connection, input.logger);
  if (!client) {
    input.logger.warn("Teams chat read not configured, skipping first sync", {
      connectionId: connection.id,
    });
    return null;
  }

  const result = await syncTeamsChatRead(
    {
      id: connection.id,
      providerUserId: connection.providerUserId,
      createdAt: connection.createdAt,
    },
    client,
    { logger: input.logger },
  );
  input.logger.info("Teams chat read first sync finished", {
    connectionId: connection.id,
    conversations: result.conversations,
    messages: result.messages,
    failedConversations: result.failedConversations.length,
  });

  const config = getTeamsChatReadConfig();
  if (config) {
    const subscriptions = await createTeamsChatSubscriptions({
      connectionId: connection.id,
      client,
      notificationUrl: chatReadTeamsNotificationUrl(),
      clientStateSecret: config.notificationSecret,
      logger: input.logger,
    });
    input.logger.info("Teams chat read subscriptions created", {
      connectionId: connection.id,
      subscriptions,
    });
  }

  return result;
}

/**
 * Keeps Teams live: renew a subscription inside its window, and fall back to
 * polling a connection whose subscription has lapsed so a missed webhook costs
 * latency, never messages. Called from an app route, never a deploy schedule.
 */
export async function maintainTeamsChatRead(input: {
  logger: Logger;
  now?: number;
  /** The run's end: no connection or chat is read after it; the next run goes on. */
  deadlineAt?: number;
}): Promise<{ renewed: number; polled: number }> {
  const config = getTeamsChatReadConfig();
  if (!config) return { renewed: 0, polled: 0 };

  const renewalWindowMs = TEAMS_SUBSCRIPTION_RENEWAL_WINDOW_MINUTES * 60_000;
  const connections = await prisma.chatReadConnection.findMany({
    where: { provider: ChatReadProvider.TEAMS, isConnected: true },
  });

  let renewed = 0;
  for (const connection of connections) {
    if (
      !subscriptionNeedsRenewal(
        connection.subscriptionExpiresAt,
        renewalWindowMs,
        input.now,
      )
    ) {
      continue;
    }
    const client = await createTeamsClientForConnection(
      connection,
      input.logger,
    );
    if (!client) continue;
    try {
      const created = await createTeamsChatSubscriptions({
        connectionId: connection.id,
        client,
        notificationUrl: chatReadTeamsNotificationUrl(),
        clientStateSecret: config.notificationSecret,
        logger: input.logger,
      });
      if (created > 0) renewed += 1;
    } catch (error) {
      input.logger.warn("Teams chat read subscription renewal failed", {
        connectionId: connection.id,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  const stale = await findTeamsConnectionsNeedingPolling({
    renewalWindowMs,
    pollIntervalMs: TEAMS_POLL_FALLBACK_MINUTES * 60_000,
    now: input.now,
  });
  // A connection whose immediate message fetch failed gets re-synced here too,
  // whether or not its subscription has also lapsed, so the message a failed
  // fetch left out is never stuck waiting on an unrelated renewal window.
  const pendingFetchConnectionIds =
    await findTeamsConnectionsNeedingPendingFetch();
  const staleIds = new Set(stale.map((connection) => connection.id));
  const toPoll = new Set([...staleIds, ...pendingFetchConnectionIds]);

  let polled = 0;
  for (const connectionId of toPoll) {
    if (input.deadlineAt !== undefined && Date.now() >= input.deadlineAt) break;
    const row = connections.find((candidate) => candidate.id === connectionId);
    if (!row) continue;
    const client = await createTeamsClientForConnection(row, input.logger);
    if (!client) continue;
    try {
      // A lapsed subscription needs the whole list; a failed fetch of one
      // message only needs that conversation read again.
      const marked = staleIds.has(connectionId)
        ? undefined
        : (
            await prisma.chatReadConversation.findMany({
              where: { connectionId, pendingFetch: true },
              select: { providerConversationId: true },
            })
          ).map((conversation) => conversation.providerConversationId);
      await syncTeamsChatRead(
        {
          id: row.id,
          providerUserId: row.providerUserId,
          createdAt: row.createdAt,
        },
        client,
        {
          logger: input.logger,
          onlyProviderConversationIds: marked,
          deadlineAt: input.deadlineAt,
        },
      );
      polled += 1;
    } catch (error) {
      input.logger.warn("Teams chat read poll fallback failed", {
        connectionId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  return { renewed, polled };
}

const busyResult: ChatReadSyncResult = {
  conversations: 0,
  messages: 0,
  rateLimited: 0,
  failedConversations: [],
  stopped: null,
};

function slackConnection(connection: {
  id: string;
  accessToken: string | null;
  workspaceId: string;
  providerUserId: string | null;
  createdAt: Date;
}) {
  return {
    id: connection.id,
    accessToken: connection.accessToken,
    workspaceId: connection.workspaceId,
    providerUserId: connection.providerUserId,
    createdAt: connection.createdAt,
  };
}

/**
 * Reads connected Slack workspaces again, so a missed event, a deletion while
 * the server was off, or reading in Slack itself still arrives. A connection
 * starts at most once per 15 minutes; the run starts no new conversation after
 * `deadlineAt`, and the next run goes on where this one stopped.
 */
export async function maintainSlackChatRead(input: {
  logger: Logger;
  deadlineAt: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  fetchImpl?: typeof fetch;
}): Promise<{ started: number; stopped: number; failed: number }> {
  const now = input.now ?? Date.now;
  const connections = await prisma.chatReadConnection.findMany({
    where: { provider: ChatReadProvider.SLACK, isConnected: true },
  });
  connections.sort(
    (a, b) =>
      (a.lastSlackRunAt?.getTime() ?? 0) - (b.lastSlackRunAt?.getTime() ?? 0) ||
      (a.lastSyncedAt?.getTime() ?? 0) - (b.lastSyncedAt?.getTime() ?? 0),
  );

  const summary = { started: 0, stopped: 0, failed: 0 };
  for (const connection of connections) {
    if (now() >= input.deadlineAt) break;
    if (!connection.accessToken) continue;
    const owner = randomUUID();
    const claimed = await takeChatReadLease({
      connectionId: connection.id,
      owner,
      now: now(),
      minIntervalMs: CHAT_READ_CONNECTION_INTERVAL_MS,
    });
    if (!claimed) continue;
    summary.started += 1;
    let restoreLastRunAt: Date | null | undefined;
    try {
      const result = await syncSlackChatRead(slackConnection(connection), {
        logger: input.logger,
        now,
        sleep: input.sleep,
        fetchImpl: input.fetchImpl,
        deadlineAt: input.deadlineAt,
        keepLease: () =>
          takeChatReadLease({ connectionId: connection.id, owner, now: now() }),
      });
      if (result.stopped) {
        summary.stopped += 1;
        restoreLastRunAt = connection.lastSlackRunAt;
      }
    } catch (error) {
      summary.failed += 1;
      input.logger.warn("Slack chat read failed", {
        connectionId: connection.id,
        error: error instanceof Error ? error.message : String(error),
      });
    } finally {
      await releaseChatReadLease({
        connectionId: connection.id,
        owner,
        restoreLastRunAt,
      });
    }
  }
  return summary;
}

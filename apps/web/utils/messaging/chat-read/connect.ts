import { ChatReadProvider } from "@/generated/prisma/enums";
import type { Logger } from "@/utils/logger";
import prisma from "@/utils/prisma";
import {
  TEAMS_POLL_FALLBACK_MINUTES,
  TEAMS_SUBSCRIPTION_RENEWAL_WINDOW_MINUTES,
} from "./constants";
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
}): Promise<ChatReadSyncResult | null> {
  const connection = await prisma.chatReadConnection.findUnique({
    where: { id: input.connectionId },
  });
  if (!connection?.isConnected) return null;

  if (connection.provider === ChatReadProvider.SLACK) {
    const result = await syncSlackChatRead(
      {
        id: connection.id,
        accessToken: connection.accessToken,
        workspaceId: connection.workspaceId,
        providerUserId: connection.providerUserId,
        createdAt: connection.createdAt,
      },
      { logger: input.logger },
    );
    input.logger.info("Slack chat read first sync finished", {
      connectionId: connection.id,
      conversations: result.conversations,
      messages: result.messages,
      rateLimited: result.rateLimited,
      failedConversations: result.failedConversations.length,
    });
    return result;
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
  const toPoll = new Set([
    ...stale.map((connection) => connection.id),
    ...pendingFetchConnectionIds,
  ]);

  let polled = 0;
  for (const connectionId of toPoll) {
    const row = connections.find((candidate) => candidate.id === connectionId);
    if (!row) continue;
    const client = await createTeamsClientForConnection(row, input.logger);
    if (!client) continue;
    try {
      await syncTeamsChatRead(
        {
          id: row.id,
          providerUserId: row.providerUserId,
          createdAt: row.createdAt,
        },
        client,
        { logger: input.logger },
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

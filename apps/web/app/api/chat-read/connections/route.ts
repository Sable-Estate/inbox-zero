import { NextResponse } from "next/server";
import { ChatReadProvider } from "@/generated/prisma/enums";
import { withEmailAccount } from "@/utils/middleware";
import prisma from "@/utils/prisma";
import {
  getSlackChatReadConfig,
  getTeamsChatReadConfig,
  isChatReadEnabled,
} from "@/utils/messaging/chat-read/config";

export type GetChatReadConnectionsResponse = Awaited<
  ReturnType<typeof getChatReadConnections>
>;

/** Connection status for the settings section. Never returns a token. */
export const GET = withEmailAccount(
  "chat-read/connections",
  async (request) => {
    const { emailAccountId } = request.auth;
    return NextResponse.json(await getChatReadConnections({ emailAccountId }));
  },
);

async function getChatReadConnections({
  emailAccountId,
}: {
  emailAccountId: string;
}) {
  const enabled = isChatReadEnabled();
  const connections = await prisma.chatReadConnection.findMany({
    where: { emailAccountId },
    select: {
      id: true,
      provider: true,
      workspaceName: true,
      isConnected: true,
      scopes: true,
      lastSyncedAt: true,
      subscriptionExpiresAt: true,
      _count: { select: { conversations: true } },
    },
    orderBy: { provider: "asc" },
  });

  return {
    enabled,
    availableProviders: [
      ...(enabled && getSlackChatReadConfig() ? [ChatReadProvider.SLACK] : []),
      ...(enabled && getTeamsChatReadConfig() ? [ChatReadProvider.TEAMS] : []),
    ],
    connections: connections.map((connection) => ({
      id: connection.id,
      provider: connection.provider,
      workspaceName: connection.workspaceName,
      isConnected: connection.isConnected,
      scopes: connection.scopes,
      lastSyncedAt: connection.lastSyncedAt,
      subscriptionExpiresAt: connection.subscriptionExpiresAt,
      conversationCount: connection._count.conversations,
    })),
  };
}

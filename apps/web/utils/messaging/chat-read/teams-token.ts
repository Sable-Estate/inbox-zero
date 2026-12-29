import type { Logger } from "@/utils/logger";
import prisma from "@/utils/prisma";
import { chatReadTeamsRedirectUri, getTeamsChatReadConfig } from "./config";
import { refreshTeamsChatReadToken } from "./oauth";
import {
  createTeamsChatReadClient,
  type TeamsChatReadClient,
} from "./teams-client";

/**
 * A Teams client for one stored connection. Graph access tokens live about an
 * hour, so the getter refreshes lazily and persists the new tokens; the
 * connection keeps working across a long sync without a second consent.
 *
 * Kept apart from `connect.ts` and `webhooks.ts` (which both call this) so
 * neither needs to import the other: `connect.ts` already imports the
 * subscription helpers from `webhooks.ts`, and `webhooks.ts` needs this
 * function too, for the message fetch a Teams notification triggers.
 */
export async function createTeamsClientForConnection(
  connection: {
    id: string;
    accessToken: string | null;
    refreshToken: string | null;
    expiresAt: Date | null;
    workspaceId: string;
  },
  logger: Logger,
): Promise<TeamsChatReadClient | null> {
  const config = getTeamsChatReadConfig();
  if (!config) return null;

  let accessToken = connection.accessToken;
  let refreshToken = connection.refreshToken;
  let expiresAt = connection.expiresAt;

  return createTeamsChatReadClient({
    getAccessToken: async () => {
      const needsRefresh =
        !accessToken ||
        (expiresAt && expiresAt.getTime() - Date.now() < 300_000);
      if (!needsRefresh) return accessToken as string;
      if (!refreshToken) {
        throw new Error("teams_chat_read_token_expired");
      }

      const refreshed = await refreshTeamsChatReadToken({
        refreshToken,
        clientId: config.clientId,
        clientSecret: config.clientSecret,
        redirectUri: chatReadTeamsRedirectUri(),
        tenantId: connection.workspaceId,
      });

      accessToken = refreshed.accessToken;
      expiresAt = refreshed.expiresAt;
      if (refreshed.refreshToken) refreshToken = refreshed.refreshToken;

      await prisma.chatReadConnection.update({
        where: { id: connection.id },
        data: {
          accessToken,
          refreshToken,
          expiresAt,
        },
      });
      logger.info("Teams chat read token refreshed", {
        connectionId: connection.id,
      });
      return accessToken;
    },
  });
}

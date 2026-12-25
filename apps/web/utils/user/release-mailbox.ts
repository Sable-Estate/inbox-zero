import { ChatReadProvider } from "@/generated/prisma/enums";
import type { Logger } from "@/utils/logger";
import { createTeamsClientForConnection } from "@/utils/messaging/chat-read/connect";
import prisma from "@/utils/prisma";

export async function releaseTeamsSubscription({
  emailAccountId,
  logger,
}: {
  emailAccountId: string;
  logger: Logger;
}) {
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    const connection = await prisma.chatReadConnection.findFirst({
      where: { emailAccountId, provider: ChatReadProvider.TEAMS },
      select: {
        id: true,
        accessToken: true,
        refreshToken: true,
        expiresAt: true,
        workspaceId: true,
        subscriptionId: true,
      },
    });
    if (!connection?.subscriptionId) return;

    const client = await createTeamsClientForConnection(connection, logger);
    if (!client) return;

    await Promise.race([
      client.deleteSubscription(connection.subscriptionId),
      new Promise<never>((_, reject) => {
        timeout = setTimeout(
          () => reject(new Error("Teams subscription deletion timed out")),
          5000,
        );
      }),
    ]);
  } catch (error) {
    if (isNotFoundError(error)) return;
    logger.error("Failed to delete Teams subscription", {
      error,
      emailAccountId,
    });
  } finally {
    clearTimeout(timeout);
  }
}

function isNotFoundError(error: unknown) {
  return error instanceof Error && /\b404\b/.test(error.message);
}

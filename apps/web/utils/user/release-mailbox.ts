import { ChatReadProvider } from "@/generated/prisma/enums";
import { stopWatchingEmailAccount } from "@/utils/email/watch-manager";
import type { Logger } from "@/utils/logger";
import { releaseAccountRecordings } from "@/utils/meeting-recorder/delete-media";
import { createTeamsClientForConnection } from "@/utils/messaging/chat-read/teams-token";
import prisma from "@/utils/prisma";

export async function releaseMailbox({
  emailAccountId,
  provider,
  subscriptionId,
  logger,
}: {
  emailAccountId: string;
  provider: string;
  subscriptionId: string | null;
  logger: Logger;
}) {
  try {
    await stopWatchingEmailAccount({
      emailAccountId,
      provider,
      subscriptionId,
      logger,
    });
  } catch (error) {
    logger.error("Failed to stop watching mailbox during removal", {
      error,
      emailAccountId,
    });
  }
  await releaseTeamsSubscription({ emailAccountId, logger });

  await releaseAccountRecordings({ emailAccountId, logger });
}

export async function releaseTeamsSubscription({
  emailAccountId,
  logger,
}: {
  emailAccountId: string;
  logger: Logger;
}) {
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      deleteTeamsSubscription({ emailAccountId, logger }),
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

async function deleteTeamsSubscription({
  emailAccountId,
  logger,
}: {
  emailAccountId: string;
  logger: Logger;
}) {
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
  await client.deleteSubscription(connection.subscriptionId);
}

function isNotFoundError(error: unknown) {
  return error instanceof Error && /\b404\b/.test(error.message);
}

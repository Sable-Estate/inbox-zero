import prisma from "@/utils/prisma";
import type { SavedOutputSourceKind } from "@/generated/prisma/client";

type SourceRow = {
  id: string;
  kind: SavedOutputSourceKind;
  emailAccountId: string | null;
  conversationId: string | null;
  fileId: string | null;
};

/**
 * Which of an output's sources are still reachable, one query per kind
 * (not per source): the mailbox got unlinked (or the row is now someone
 * else's — only possible by the emailAccountId having moved to another
 * user), the conversation is gone, or the file was deleted.
 */
export async function checkSourceAvailability({
  userId,
  sources,
}: {
  userId: string;
  sources: ReadonlyArray<SourceRow>;
}): Promise<Map<string, boolean>> {
  const availability = new Map<string, boolean>();

  const emailAccountIds = [
    ...new Set(
      sources
        .filter((source) => source.kind !== "CHAT")
        .map((source) => source.emailAccountId)
        .filter((id): id is string => id !== null),
    ),
  ];
  const ownedEmailAccountIds = emailAccountIds.length
    ? new Set(
        (
          await prisma.emailAccount.findMany({
            where: { id: { in: emailAccountIds }, userId },
            select: { id: true },
          })
        ).map((account) => account.id),
      )
    : new Set<string>();

  const conversationIds = [
    ...new Set(
      sources
        .filter((source) => source.kind === "CHAT")
        .map((source) => source.conversationId)
        .filter((id): id is string => id !== null),
    ),
  ];
  const availableConversationIds = conversationIds.length
    ? new Set(
        (
          await prisma.chatReadConversation.findMany({
            where: {
              id: { in: conversationIds },
              connection: { emailAccount: { userId } },
            },
            select: { id: true },
          })
        ).map((conversation) => conversation.id),
      )
    : new Set<string>();

  const fileIds = [
    ...new Set(
      sources
        .filter((source) => source.kind === "FILE")
        .map((source) => source.fileId)
        .filter((id): id is string => id !== null),
    ),
  ];
  const availableFileIds = fileIds.length
    ? new Set(
        (
          await prisma.storageFile.findMany({
            where: {
              id: { in: fileIds },
              deletedAt: null,
              emailAccount: { userId },
            },
            select: { id: true },
          })
        ).map((file) => file.id),
      )
    : new Set<string>();

  for (const source of sources) {
    if (source.kind === "EMAIL") {
      availability.set(
        source.id,
        source.emailAccountId !== null &&
          ownedEmailAccountIds.has(source.emailAccountId),
      );
    } else if (source.kind === "CHAT") {
      availability.set(
        source.id,
        source.conversationId !== null &&
          availableConversationIds.has(source.conversationId),
      );
    } else {
      availability.set(
        source.id,
        source.fileId !== null &&
          availableFileIds.has(source.fileId) &&
          source.emailAccountId !== null &&
          ownedEmailAccountIds.has(source.emailAccountId),
      );
    }
  }

  return availability;
}

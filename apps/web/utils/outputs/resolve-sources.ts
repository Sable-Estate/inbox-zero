import type { Logger } from "@/utils/logger";
import { SafeError } from "@/utils/error";
import { resolveMcpEmailAccount } from "@/utils/mcp/account-selection";
import { createMcpEmailProvider } from "@/utils/mcp/mailbox-budget";
import { prefixPath } from "@/utils/path";
import prisma from "@/utils/prisma";
import type { ResolvedOutputSource } from "./types";

export type RawOutputSource = {
  kind: "email" | "chat" | "file";
  emailAccountId?: string;
  messageId?: string;
  conversationId?: string;
  fileId?: string;
};

/**
 * Resolves the sources an AI app gave save_output into what gets stored —
 * title and link always come from this lookup, never from the caller. If
 * any one source can't be found (wrong kind of id, or not this user's),
 * nothing is saved; the error names which one.
 */
export async function resolveOutputSources({
  userId,
  sources,
  logger,
}: {
  userId: string;
  sources: RawOutputSource[];
  logger: Logger;
}): Promise<ResolvedOutputSource[]> {
  const resolved: ResolvedOutputSource[] = [];
  for (let index = 0; index < sources.length; index++) {
    const source = sources[index];
    const result = await resolveOneSource({ userId, source, logger });
    if (!result) {
      throw new SafeError(
        `Can't find source ${index + 1} (${source.kind}). Nothing was saved.`,
      );
    }
    resolved.push(result);
  }
  return resolved;
}

function resolveOneSource({
  userId,
  source,
  logger,
}: {
  userId: string;
  source: RawOutputSource;
  logger: Logger;
}): Promise<ResolvedOutputSource | null> {
  if (source.kind === "email")
    return resolveEmailSource({ userId, source, logger });
  if (source.kind === "chat") return resolveChatSource({ userId, source });
  if (source.kind === "file") return resolveFileSource({ userId, source });
  return Promise.resolve(null);
}

async function resolveEmailSource({
  userId,
  source,
  logger,
}: {
  userId: string;
  source: RawOutputSource;
  logger: Logger;
}): Promise<ResolvedOutputSource | null> {
  if (!source.emailAccountId || !source.messageId) return null;
  try {
    const emailAccount = await resolveMcpEmailAccount({
      userId,
      emailAccountId: source.emailAccountId,
    });
    const emailProvider = await createMcpEmailProvider({
      emailAccountId: emailAccount.id,
      provider: emailAccount.provider,
      logger,
    });
    const message = await emailProvider.getMessage(source.messageId);
    return {
      kind: "EMAIL",
      emailAccountId: emailAccount.id,
      messageId: message.id,
      threadId: message.threadId,
      conversationId: null,
      fileId: null,
      title: message.subject ?? null,
      link: prefixPath(
        emailAccount.id,
        `/mail?${new URLSearchParams({ "thread-id": message.threadId })}`,
      ),
    };
  } catch {
    return null;
  }
}

async function resolveChatSource({
  userId,
  source,
}: {
  userId: string;
  source: RawOutputSource;
}): Promise<ResolvedOutputSource | null> {
  if (!source.conversationId) return null;
  const conversation = await prisma.chatReadConversation.findFirst({
    where: {
      id: source.conversationId,
      connection: { emailAccount: { userId } },
    },
    select: {
      id: true,
      name: true,
      webUrl: true,
      connection: { select: { emailAccountId: true } },
    },
  });
  if (!conversation) return null;
  return {
    kind: "CHAT",
    emailAccountId: conversation.connection.emailAccountId,
    messageId: null,
    threadId: null,
    conversationId: conversation.id,
    fileId: null,
    title: conversation.name ?? null,
    link: conversation.webUrl ?? null,
  };
}

async function resolveFileSource({
  userId,
  source,
}: {
  userId: string;
  source: RawOutputSource;
}): Promise<ResolvedOutputSource | null> {
  if (!source.fileId) return null;
  const file = await prisma.storageFile.findFirst({
    where: { id: source.fileId, deletedAt: null, emailAccount: { userId } },
    select: { id: true, name: true, webUrl: true, emailAccountId: true },
  });
  if (!file) return null;
  return {
    kind: "FILE",
    emailAccountId: file.emailAccountId,
    messageId: null,
    threadId: null,
    conversationId: null,
    fileId: file.id,
    title: file.name ?? null,
    link: file.webUrl ?? null,
  };
}

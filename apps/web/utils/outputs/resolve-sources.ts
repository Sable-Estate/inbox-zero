import { mapWithConcurrency } from "@/utils/async";
import { isMessageNotFoundError } from "@/utils/email/is-message-not-found-error";
import type { EmailProvider } from "@/utils/email/types";
import type { Logger } from "@/utils/logger";
import { isOutlookItemNotFoundError, SafeError } from "@/utils/error";
import { listMcpEmailAccounts } from "@/utils/mcp/account-selection";
import { createMcpEmailProvider } from "@/utils/mcp/mailbox-budget";
import { prefixPath } from "@/utils/path";
import prisma from "@/utils/prisma";
import type { ResolvedOutputSource } from "./types";

// Microsoft Graph allows 4 requests at a time per mailbox.
const LOOKUPS_AT_ONCE = 4;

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
 * nothing is saved; the error names which one. Any other failure (a busy
 * mailbox, an expired sign-in) is passed on as it is, so the app can retry.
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
  const openMailbox = createMailboxOpener({ userId, logger });
  const resolved = await mapWithConcurrency(
    sources,
    LOOKUPS_AT_ONCE,
    (source) => resolveOneSource({ userId, source, openMailbox }),
  );
  return resolved.map((result, index) => {
    if (!result) {
      throw new SafeError(
        `Can't find source ${index + 1} (${sources[index].kind}). Nothing was saved.`,
      );
    }
    return result;
  });
}

type OpenMailbox = (emailAccountId: string) => Promise<EmailProvider | null>;

function resolveOneSource({
  userId,
  source,
  openMailbox,
}: {
  userId: string;
  source: RawOutputSource;
  openMailbox: OpenMailbox;
}): Promise<ResolvedOutputSource | null> {
  if (source.kind === "email")
    return resolveEmailSource({ source, openMailbox });
  if (source.kind === "chat") return resolveChatSource({ userId, source });
  if (source.kind === "file") return resolveFileSource({ userId, source });
  return Promise.resolve(null);
}

/** Opens each of the person's mailboxes once; null for one that isn't theirs. */
function createMailboxOpener({
  userId,
  logger,
}: {
  userId: string;
  logger: Logger;
}): OpenMailbox {
  let accounts: ReturnType<typeof listMcpEmailAccounts> | undefined;
  const mailboxes = new Map<string, Promise<EmailProvider | null>>();

  const open: OpenMailbox = async (emailAccountId) => {
    accounts ??= listMcpEmailAccounts(userId);
    const account = (await accounts).find(({ id }) => id === emailAccountId);
    if (!account) return null;
    return createMcpEmailProvider({
      emailAccountId: account.id,
      provider: account.provider,
      logger,
    });
  };

  return (emailAccountId) => {
    const mailbox = mailboxes.get(emailAccountId) ?? open(emailAccountId);
    mailboxes.set(emailAccountId, mailbox);
    return mailbox;
  };
}

async function resolveEmailSource({
  source: { emailAccountId, messageId },
  openMailbox,
}: {
  source: RawOutputSource;
  openMailbox: OpenMailbox;
}): Promise<ResolvedOutputSource | null> {
  if (!emailAccountId || !messageId) return null;
  const mailbox = await openMailbox(emailAccountId);
  if (!mailbox) return null;

  const message = await mailbox
    .getMessage(messageId, { format: "metadata" })
    .catch((error: unknown) => {
      if (isMessageNotFoundError(error) || isOutlookItemNotFoundError(error))
        return null;
      throw error;
    });
  if (!message) return null;

  return {
    kind: "EMAIL",
    emailAccountId,
    messageId: message.id,
    threadId: message.threadId,
    conversationId: null,
    fileId: null,
    title: message.subject ?? null,
    link: prefixPath(
      emailAccountId,
      `/mail?${new URLSearchParams({ "thread-id": message.threadId })}`,
    ),
  };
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
      connection: {
        select: { emailAccountId: true, provider: true, providerUserId: true },
      },
      messages: {
        orderBy: { sentAt: "desc" },
        take: 20,
        select: { senderId: true, senderName: true },
      },
    },
  });
  if (!conversation) return null;
  const { connection, messages } = conversation;
  const other = messages.find(
    ({ senderId }) => senderId !== connection.providerUserId,
  );
  return {
    kind: "CHAT",
    emailAccountId: connection.emailAccountId,
    messageId: null,
    threadId: null,
    conversationId: conversation.id,
    fileId: null,
    // The same order of names as a chat in search_everything.
    title:
      conversation.name?.trim() ||
      other?.senderName?.trim() ||
      other?.senderId?.trim() ||
      (connection.provider === "SLACK" ? "Slack" : "Teams"),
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

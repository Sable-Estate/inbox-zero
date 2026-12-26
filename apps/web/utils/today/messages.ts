import { listChatConversations } from "@/utils/messaging/chat-read/store";
import type { Logger } from "@/utils/logger";
import { TODAY_BLOCK_ROWS } from "@/utils/today/waiting";

export type ChatRow = {
  conversationId: string;
  emailAccountId: string;
  name: string;
  text: string;
  workspace: string | null;
  date: string;
};

export async function loadUnansweredChats({
  accounts,
  logger,
}: {
  accounts: { id: string }[];
  logger: Logger;
}) {
  const failedAccountIds: string[] = [];
  const unreadable = new Set<string>();
  const found: Array<ChatRow & { at: number }> = [];

  await Promise.all(
    accounts.map(async (account) => {
      try {
        const conversations = await listChatConversations({
          emailAccountId: account.id,
        });
        for (const conversation of conversations) {
          const last = conversation.lastMessage;
          if (conversation.kind !== "DM" && conversation.kind !== "GROUP_DM")
            continue;
          // The last read of this conversation failed, so a new message may
          // be missing: it cannot be counted as "nothing waiting".
          if (conversation.syncError && !unreadable.has(account.id))
            unreadable.add(account.id);
          if (conversation.unreadCount <= 0 || !last) continue;
          if (last.senderId && last.senderId === conversation.providerUserId)
            continue;
          const at = (conversation.lastMessageAt ?? last.sentAt).getTime();
          found.push({
            conversationId: conversation.id,
            emailAccountId: account.id,
            name: conversation.name || last.senderName || "",
            text: last.text,
            workspace: conversation.workspaceName,
            date: new Date(at).toISOString(),
            at,
          });
        }
      } catch (error) {
        logger.error("Failed to read chats for today", {
          error,
          emailAccountId: account.id,
        });
        failedAccountIds.push(account.id);
      }
    }),
  );

  for (const id of unreadable) {
    if (!failedAccountIds.includes(id)) failedAccountIds.push(id);
  }
  found.sort((a, b) => b.at - a.at);
  const totalByAccount: Record<string, number> = {};
  for (const row of found)
    totalByAccount[row.emailAccountId] =
      (totalByAccount[row.emailAccountId] ?? 0) + 1;
  return {
    rows: found.slice(0, TODAY_BLOCK_ROWS).map(({ at: _at, ...row }) => row),
    total: found.length,
    totalByAccount,
    failedAccountIds,
  };
}

import { NextResponse } from "next/server";
import { ChatReadProvider } from "@/generated/prisma/enums";
import { withEmailAccount } from "@/utils/middleware";
import { listChatConversations } from "@/utils/messaging/chat-read/store";

export type GetChatReadConversationsResponse = Awaited<
  ReturnType<typeof getChatReadConversations>
>;

/**
 * The "Chats" list for the All inboxes screen: every conversation of the
 * caller's own read connections, newest message first.
 */
export const GET = withEmailAccount(
  "chat-read/conversations",
  async (request) => {
    const { emailAccountId } = request.auth;
    const source = request.nextUrl.searchParams.get("source");
    return NextResponse.json(
      await getChatReadConversations({
        emailAccountId,
        source:
          source === ChatReadProvider.SLACK || source === ChatReadProvider.TEAMS
            ? source
            : "ALL",
      }),
    );
  },
);

async function getChatReadConversations({
  emailAccountId,
  source,
}: {
  emailAccountId: string;
  source: ChatReadProvider | "ALL";
}) {
  const conversations = await listChatConversations({
    emailAccountId,
    source,
  });

  return {
    conversations: conversations.map((conversation) => ({
      id: conversation.id,
      provider: conversation.provider,
      workspaceName: conversation.workspaceName,
      name: conversation.name,
      kind: conversation.kind,
      lastMessageAt: conversation.lastMessageAt,
      unreadCount: conversation.unreadCount,
      syncError: conversation.syncError,
      lastMessage: conversation.lastMessage && {
        id: conversation.lastMessage.id,
        senderName: conversation.lastMessage.senderName,
        sentAt: conversation.lastMessage.sentAt,
        text: conversation.lastMessage.text,
        isOwn:
          conversation.providerUserId !== null &&
          conversation.lastMessage.senderId === conversation.providerUserId,
      },
    })),
  };
}

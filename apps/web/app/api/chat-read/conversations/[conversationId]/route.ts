import { NextResponse } from "next/server";
import { withEmailAccount } from "@/utils/middleware";
import { listChatMessages } from "@/utils/messaging/chat-read/store";

export type GetChatReadConversationResponse = Awaited<
  ReturnType<typeof getChatReadConversation>
>;

/**
 * Messages of one conversation. The account filter is inside the query, so a
 * conversation id belonging to somebody else resolves to `conversation: null`
 * rather than to their messages.
 */
export const GET = withEmailAccount(
  "chat-read/conversation",
  async (request, { params }) => {
    const { emailAccountId } = request.auth;
    const { conversationId } = await params;

    if (!conversationId) {
      return NextResponse.json(
        { error: "Conversation ID is required." },
        { status: 400 },
      );
    }

    const limit = Number.parseInt(
      request.nextUrl.searchParams.get("limit") ?? "",
      10,
    );

    return NextResponse.json(
      await getChatReadConversation({
        emailAccountId,
        conversationId,
        ...(Number.isFinite(limit) && limit > 0 ? { limit } : {}),
      }),
    );
  },
);

async function getChatReadConversation({
  emailAccountId,
  conversationId,
  limit,
}: {
  emailAccountId: string;
  conversationId: string;
  limit?: number;
}) {
  const { conversation, messages } = await listChatMessages({
    emailAccountId,
    conversationId,
    limit,
  });

  return {
    conversation: conversation && {
      id: conversation.id,
      provider: conversation.provider,
      workspaceName: conversation.workspaceName,
      providerConversationId: conversation.providerConversationId,
      name: conversation.name,
      kind: conversation.kind,
      lastMessageAt: conversation.lastMessageAt,
    },
    messages: messages.map((message) => ({
      id: message.id,
      senderId: message.senderId,
      senderName: message.senderName,
      sentAt: message.sentAt,
      text: message.text,
      permalink: message.permalink,
      threadId: message.threadId,
      isRead: message.isRead,
    })),
  };
}

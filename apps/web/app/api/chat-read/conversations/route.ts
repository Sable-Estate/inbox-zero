import { NextResponse } from "next/server";
import { ChatReadProvider } from "@/generated/prisma/enums";
import { withEmailAccount } from "@/utils/middleware";
import { listChatConversations } from "@/utils/messaging/chat-read/store";
import { engineErrorResponse } from "@/utils/engine/tags/http";
import { placeKey } from "@/utils/engine/tags/place-types";
import { readPlaceTags } from "@/utils/engine/tags/read";
import { readTagsWithin } from "@/utils/engine/tags/read-within";
import { taggedConversations } from "@/utils/engine/tags/tagged-conversations";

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
    const { emailAccountId, userId } = request.auth;
    const source = request.nextUrl.searchParams.get("source");
    const includeDone = request.nextUrl.searchParams.get("done") === "true";
    const tag = request.nextUrl.searchParams.get("tag")?.trim() || undefined;
    try {
      return NextResponse.json(
        await getChatReadConversations({
          userId,
          emailAccountId,
          source:
            source === ChatReadProvider.SLACK ||
            source === ChatReadProvider.TEAMS
              ? source
              : "ALL",
          includeDone,
          tag,
        }),
      );
    } catch (error) {
      // A tag that cannot be filtered by is an error, never an unfiltered list.
      if (tag) return engineErrorResponse(error);
      throw error;
    }
  },
);

async function getChatReadConversations({
  userId,
  emailAccountId,
  source,
  includeDone,
  tag,
}: {
  userId: string;
  emailAccountId: string;
  source: ChatReadProvider | "ALL";
  includeDone: boolean;
  tag?: string;
}) {
  const tagged = tag ? await taggedConversations(userId, tag) : undefined;
  const conversations = await listChatConversations({
    emailAccountId,
    source,
    includeDone,
    only: tagged?.conversations,
  });
  const places = conversations.map((c) => ({
    kind: "conversation" as const,
    conversationId: c.id,
  }));
  // Late or failing: what waits to be sent still shows.
  const read =
    (await readTagsWithin(userId, places)) ??
    (await readPlaceTags(userId, places, { offline: true }));

  return {
    truncated: tagged?.truncated ?? false,
    conversations: conversations.map((conversation) => ({
      id: conversation.id,
      provider: conversation.provider,
      workspaceName: conversation.workspaceName,
      name: conversation.name,
      kind: conversation.kind,
      lastMessageAt: conversation.lastMessageAt,
      unreadCount: conversation.unreadCount,
      syncError: conversation.syncError,
      isDone: Boolean(conversation.doneAt),
      ...tagFields(read, conversation.id),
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

function tagFields(
  read: Awaited<ReturnType<typeof readPlaceTags>> | null,
  conversationId: string,
) {
  const key = placeKey({ kind: "conversation", conversationId });
  return {
    // Absent when the engine is off or did not answer in time.
    tags: read?.enabled ? (read.tags[key] ?? []) : undefined,
    tagsStale: read?.enabled ? read.stale : undefined,
    tagsWaiting: read?.enabled ? read.waiting[key] : undefined,
    tagsAvailable: read?.enabled ? !read.unavailable.includes(key) : false,
  };
}

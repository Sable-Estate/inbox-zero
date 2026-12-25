import { NextResponse } from "next/server";
import { withEmailAccount } from "@/utils/middleware";
import {
  findRememberedSenderNames,
  listChatMessages,
} from "@/utils/messaging/chat-read/store";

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

    const searchParams = request.nextUrl.searchParams;
    const limit = Number.parseInt(searchParams.get("limit") ?? "", 10);
    const before = parseBeforeParam(searchParams);
    if (before === "invalid") {
      return NextResponse.json(
        { error: "Invalid 'before'/'beforeId' paging cursor." },
        { status: 400 },
      );
    }

    return NextResponse.json(
      await getChatReadConversation({
        emailAccountId,
        conversationId,
        ...(Number.isFinite(limit) && limit > 0 ? { limit } : {}),
        ...(before ? { before } : {}),
      }),
    );
  },
);

/**
 * `undefined` means no cursor was given at all — a valid request for the
 * newest page. `"invalid"` means one was given but could not be used: only
 * one of `before`/`beforeId` present, or `before` not a parseable date. The
 * two are never conflated, so a typo in the cursor cannot silently fall back
 * to the newest page instead of being rejected.
 */
function parseBeforeParam(
  searchParams: URLSearchParams,
): { sentAt: Date; id: string } | undefined | "invalid" {
  const sentAt = searchParams.get("before");
  const id = searchParams.get("beforeId");
  if (!sentAt && !id) return;
  if (!sentAt || !id) return "invalid";
  const parsed = new Date(sentAt);
  if (Number.isNaN(parsed.getTime())) return "invalid";
  return { sentAt: parsed, id };
}

async function getChatReadConversation({
  emailAccountId,
  conversationId,
  limit,
  before,
}: {
  emailAccountId: string;
  conversationId: string;
  limit?: number;
  before?: { sentAt: Date; id: string };
}) {
  const { conversation, messages, hasMore, nextBefore } =
    await listChatMessages({
      emailAccountId,
      conversationId,
      limit,
      before,
    });

  const providerUserId = conversation?.providerUserId;
  const mentionedIds = [
    ...new Set(
      messages.flatMap((message) =>
        [...message.text.matchAll(/<@([A-Z0-9]+)>/g)].map((match) => match[1]),
      ),
    ),
  ];
  const senderNames = conversation
    ? await findRememberedSenderNames({
        connectionId: conversation.connectionId,
        senderIds: mentionedIds,
      })
    : {};

  return {
    conversation: conversation && {
      id: conversation.id,
      provider: conversation.provider,
      workspaceName: conversation.workspaceName,
      providerConversationId: conversation.providerConversationId,
      name: conversation.name,
      kind: conversation.kind,
      lastMessageAt: conversation.lastMessageAt,
      syncError: conversation.syncError,
      isDone: Boolean(conversation.doneAt),
      openUrl: openUrlFor(conversation),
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
      isOwn: providerUserId !== null && message.senderId === providerUserId,
    })),
    senderNames,
    hasMore,
    position: nextBefore,
  };
}

/** Slack has no stored deep link, so it is built from the workspace and channel ids. Teams stores Graph's own `webUrl`, when it gave one. */
function openUrlFor(conversation: {
  provider: "SLACK" | "TEAMS";
  workspaceId: string;
  providerConversationId: string;
  webUrl: string | null;
}): string | null {
  if (conversation.provider === "TEAMS") return conversation.webUrl;
  return `https://app.slack.com/client/${encodeURIComponent(conversation.workspaceId)}/${encodeURIComponent(conversation.providerConversationId)}`;
}

"use client";

import { Trans, useLingui } from "@lingui/react/macro";
import { useCallback, useState } from "react";
import { useQueryState } from "nuqs";
import useSWR from "swr";
import { MessageCircleIcon, MessagesSquareIcon } from "lucide-react";
import { Button } from "@/components/ui/button";
import { LoadingContent } from "@/components/LoadingContent";
import type { GetChatReadConversationResponse } from "@/app/api/chat-read/conversations/[conversationId]/route";
import type { GetChatReadConversationsResponse } from "@/app/api/chat-read/conversations/route";
import type { GetChatReadConnectionsResponse } from "@/app/api/chat-read/connections/route";
import { markChatReadAction } from "@/utils/actions/chat-read";
import { fetchWithAccount } from "@/utils/fetch";

type Source = "ALL" | "SLACK" | "TEAMS";

/**
 * The "Chats" view of the All inboxes screen: the signed-in person's own Slack
 * conversations and Teams chats, newest first. Everything here is read — there
 * is no composer, no reaction and no delete, because the connection's scopes do
 * not allow any of them.
 */
export function ChatInbox({ emailAccountId }: { emailAccountId: string }) {
  const { t } = useLingui();
  const [source, setSource] = useState<Source>("ALL");
  // The open conversation lives in the address so a search result can link to
  // it and Back returns to the list.
  const [selectedId, setSelectedId] = useQueryState("conversationId");

  const connectionsKey = ["chat-read-connections", emailAccountId];
  const { data: connections } = useSWR(connectionsKey, async () => {
    const response = await fetchWithAccount({
      url: "/api/chat-read/connections",
      emailAccountId,
    });
    if (!response.ok) throw new Error("Failed to load chat connections");
    return (await response.json()) as GetChatReadConnectionsResponse;
  });

  const listKey = ["chat-read-conversations", emailAccountId, source];
  const { data, isLoading, error, mutate } = useSWR(listKey, async () => {
    const response = await fetchWithAccount({
      url: `/api/chat-read/conversations?source=${source}`,
      emailAccountId,
    });
    if (!response.ok) throw new Error("Failed to load chats");
    return (await response.json()) as GetChatReadConversationsResponse;
  });

  const connected = (connections?.connections ?? []).filter(
    (connection) => connection.isConnected,
  );

  const openConversation = useCallback(
    (conversationId: string) => {
      setSelectedId(conversationId);
      markChatReadAction(emailAccountId, { conversationId })
        .catch(() => {})
        .then(() => mutate());
    },
    [emailAccountId, mutate, setSelectedId],
  );

  return (
    <div className="flex h-full min-h-0 flex-1">
      <div className="flex w-full max-w-sm min-w-0 flex-col border-r">
        <div className="flex items-center justify-between gap-2 border-b px-3 py-2">
          <span className="text-sm font-medium">
            <Trans>Chats</Trans>
          </span>
          <div className="flex items-center gap-1">
            {(["ALL", "SLACK", "TEAMS"] as const).map((option) => (
              <Button
                key={option}
                variant={source === option ? "secondary" : "ghost"}
                size="xs"
                onClick={() => {
                  setSource(option);
                  setSelectedId(null);
                }}
              >
                {option === "ALL"
                  ? t`All`
                  : option === "SLACK"
                    ? t`Slack`
                    : t`Teams`}
              </Button>
            ))}
          </div>
        </div>

        <LoadingContent loading={isLoading} error={error}>
          {connected.length === 0 ? (
            <p className="px-3 py-6 text-sm text-muted-foreground">
              <Trans>
                Connect Slack or Teams in Settings to see your conversations
                here. They are read-only, and connecting never changes your
                notification bot.
              </Trans>
            </p>
          ) : (
            <div className="min-h-0 flex-1 overflow-y-auto">
              {(data?.conversations ?? []).map((conversation) => (
                <button
                  key={conversation.id}
                  type="button"
                  className={`flex w-full items-start gap-2 border-b px-3 py-2 text-left hover:bg-muted/50 ${
                    selectedId === conversation.id ? "bg-muted" : ""
                  }`}
                  onClick={() => openConversation(conversation.id)}
                >
                  <SourceBadge provider={conversation.provider} />
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-sm">
                      {conversation.name || t`Unnamed conversation`}
                    </span>
                    <span className="block truncate text-xs text-muted-foreground">
                      {conversation.workspaceName ?? conversation.kind}
                    </span>
                  </span>
                  {conversation.unreadCount > 0 && (
                    <span className="rounded-full bg-blue-500 px-1.5 text-xs text-white">
                      {conversation.unreadCount}
                    </span>
                  )}
                </button>
              ))}
              {(data?.conversations ?? []).length === 0 && (
                <p className="px-3 py-6 text-sm text-muted-foreground">
                  <Trans>No conversations yet.</Trans>
                </p>
              )}
            </div>
          )}
        </LoadingContent>
      </div>

      <div className="flex min-w-0 flex-1 flex-col">
        {selectedId ? (
          <ChatReader
            emailAccountId={emailAccountId}
            conversationId={selectedId}
          />
        ) : (
          <div className="flex flex-1 items-center justify-center text-sm text-muted-foreground">
            <Trans>Select a conversation</Trans>
          </div>
        )}
      </div>
    </div>
  );
}

function ChatReader({
  emailAccountId,
  conversationId,
}: {
  emailAccountId: string;
  conversationId: string;
}) {
  const { t } = useLingui();
  const { data, isLoading, error } = useSWR(
    ["chat-read-conversation", emailAccountId, conversationId],
    async () => {
      const response = await fetchWithAccount({
        url: `/api/chat-read/conversations/${conversationId}`,
        emailAccountId,
      });
      if (!response.ok) throw new Error("Failed to load conversation");
      return (await response.json()) as GetChatReadConversationResponse;
    },
  );

  const conversation = data?.conversation;

  return (
    <LoadingContent loading={isLoading} error={error}>
      <div className="flex min-h-0 flex-1 flex-col">
        <div className="flex items-center justify-between gap-2 border-b px-3 py-2">
          <span className="flex min-w-0 items-center gap-2 text-sm font-medium">
            {conversation && <SourceBadge provider={conversation.provider} />}
            <span className="truncate">
              {conversation?.name || t`Conversation`}
            </span>
          </span>
          {conversation && (
            <a
              href={openInProviderUrl(conversation)}
              target="_blank"
              rel="noreferrer"
              className="shrink-0 text-xs text-muted-foreground underline underline-offset-4"
            >
              {conversation.provider === "SLACK"
                ? t`Open in Slack`
                : t`Open in Teams`}
            </a>
          )}
        </div>

        <div className="min-h-0 flex-1 space-y-3 overflow-y-auto px-3 py-3">
          {(data?.messages ?? []).map((message) => (
            <div key={message.id} className="text-sm">
              <div className="flex items-baseline gap-2">
                <span className="font-medium">
                  {message.senderName || t`Unknown sender`}
                </span>
                <span className="text-xs text-muted-foreground">
                  {new Date(message.sentAt).toLocaleString()}
                </span>
              </div>
              <p className="whitespace-pre-wrap break-words text-foreground">
                {message.text}
              </p>
              {message.permalink && (
                <a
                  href={message.permalink}
                  target="_blank"
                  rel="noreferrer"
                  className="text-xs text-muted-foreground underline underline-offset-4"
                >
                  <Trans>View original</Trans>
                </a>
              )}
            </div>
          ))}
          {(data?.messages ?? []).length === 0 && (
            <p className="text-sm text-muted-foreground">
              <Trans>No messages synced for this conversation yet.</Trans>
            </p>
          )}
        </div>
      </div>
    </LoadingContent>
  );
}

function SourceBadge({ provider }: { provider: "SLACK" | "TEAMS" }) {
  const Icon = provider === "SLACK" ? MessagesSquareIcon : MessageCircleIcon;
  return (
    <span className="mt-0.5 flex shrink-0 items-center gap-1 rounded border px-1 py-0.5 text-[10px] uppercase text-muted-foreground">
      <Icon className="size-3" />
      {provider === "SLACK" ? "Slack" : "Teams"}
    </span>
  );
}

/**
 * Teams stores Graph's `webUrl` per message; for a conversation the deep link
 * is the chat itself. Slack stores no permalink on the conversation, so the
 * redirect service opens the channel in the user's own workspace.
 */
function openInProviderUrl(conversation: {
  provider: "SLACK" | "TEAMS";
  providerConversationId: string;
}): string {
  if (conversation.provider === "TEAMS") {
    return `https://teams.microsoft.com/l/chat/${encodeURIComponent(conversation.providerConversationId)}`;
  }
  return `https://slack.com/app_redirect?channel=${encodeURIComponent(conversation.providerConversationId)}`;
}

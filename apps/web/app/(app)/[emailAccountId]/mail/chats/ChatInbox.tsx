"use client";

import { Trans, useLingui } from "@lingui/react/macro";
import {
  ArrowLeftIcon,
  CheckIcon,
  ExternalLinkIcon,
  MailIcon,
} from "lucide-react";
import { useQueryState } from "nuqs";
import {
  Fragment,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import useSWR from "swr";
import type { GetChatReadConversationResponse } from "@/app/api/chat-read/conversations/[conversationId]/route";
import type { GetChatReadConnectionsResponse } from "@/app/api/chat-read/connections/route";
import type { GetChatReadConversationsResponse } from "@/app/api/chat-read/conversations/route";
import { LoadingContent } from "@/components/LoadingContent";
import { toastUndo } from "@/components/Toast";
import { Button } from "@/components/ui/button";
import {
  markChatReadAction,
  markChatUnreadAction,
  setChatDoneAction,
} from "@/utils/actions/chat-read";
import { fetchWithAccount } from "@/utils/fetch";
import {
  chatLastLine,
  chatMessageTokens,
  chatRowTime,
  mergeChatPages,
  shouldChatRefresh,
} from "./chat-presentation";

type Source = "ALL" | "SLACK" | "TEAMS";
type Conversation = GetChatReadConversationsResponse["conversations"][number];
type Message = GetChatReadConversationResponse["messages"][number];

export function ChatInbox({ emailAccountId }: { emailAccountId: string }) {
  const { t } = useLingui();
  const [source, setSource] = useState<Source>("ALL");
  const [showDone, setShowDone] = useState(false);
  const [selectedId, setSelectedId] = useQueryState("conversationId");
  const [activeIndex, setActiveIndex] = useState(0);

  const { data: connections } = useSWR(
    ["chat-read-connections", emailAccountId],
    async () => {
      const response = await fetchWithAccount({
        url: "/api/chat-read/connections",
        emailAccountId,
      });
      if (!response.ok) throw new Error("Failed to load chat connections");
      return (await response.json()) as GetChatReadConnectionsResponse;
    },
  );

  const listKey = ["chat-read-conversations", emailAccountId, source, showDone];
  const { data, isLoading, error, mutate } = useSWR(
    listKey,
    async () => {
      const response = await fetchWithAccount({
        url: `/api/chat-read/conversations?source=${source}&done=${showDone}`,
        emailAccountId,
      });
      if (!response.ok) throw new Error("Failed to load chats");
      return (await response.json()) as GetChatReadConversationsResponse;
    },
    {
      refreshInterval: () => shouldChatRefresh(document.hidden),
      revalidateOnFocus: true,
      keepPreviousData: true,
    },
  );

  const connected = (connections?.connections ?? []).filter(
    (connection) => connection.isConnected,
  );
  const providers = new Set(connected.map((connection) => connection.provider));
  const conversations = data?.conversations ?? [];

  const openConversation = useCallback(
    (conversationId: string) => {
      setSelectedId(conversationId);
      markChatReadAction(emailAccountId, { conversationId })
        .catch(() => {})
        .then(() => mutate());
    },
    [emailAccountId, mutate, setSelectedId],
  );

  const setDone = useCallback(
    async (conversationId: string, done: boolean) => {
      await setChatDoneAction(emailAccountId, { conversationId, done });
      if (done && !showDone) setSelectedId(null);
      await mutate();
      toastUndo({
        message: done ? t`Conversation done` : t`Conversation restored`,
        onUndo: async () => {
          await setChatDoneAction(emailAccountId, {
            conversationId,
            done: !done,
          });
          await mutate();
        },
      });
    },
    [emailAccountId, mutate, setSelectedId, showDone, t],
  );

  const markUnread = useCallback(
    async (conversationId: string) => {
      await markChatUnreadAction(emailAccountId, { conversationId });
      setSelectedId(null);
      await mutate();
    },
    [emailAccountId, mutate, setSelectedId],
  );

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (
        event.target instanceof HTMLElement &&
        (event.target.isContentEditable ||
          ["INPUT", "TEXTAREA", "SELECT"].includes(event.target.tagName))
      )
        return;
      if (event.key === "Escape") setSelectedId(null);
      if (selectedId && event.key.toLowerCase() === "e") {
        event.preventDefault();
        setDone(selectedId, !showDone);
        return;
      }
      if (selectedId && event.key.toLowerCase() === "u") {
        event.preventDefault();
        markUnread(selectedId);
        return;
      }
      if (selectedId) return;
      if (event.key === "ArrowDown" || event.key === "ArrowUp") {
        event.preventDefault();
        setActiveIndex((index) =>
          Math.max(
            0,
            Math.min(
              conversations.length - 1,
              index + (event.key === "ArrowDown" ? 1 : -1),
            ),
          ),
        );
      }
      if (event.key === "Enter" && conversations[activeIndex]) {
        openConversation(conversations[activeIndex].id);
      }
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [
    activeIndex,
    conversations,
    markUnread,
    openConversation,
    selectedId,
    setDone,
    setSelectedId,
    showDone,
  ]);

  return (
    <div className="flex min-h-0 flex-1">
      <section
        aria-label={t`Messages`}
        className={`${selectedId ? "hidden" : "flex"} min-w-0 flex-col border-r max-[820px]:w-full min-[821px]:flex min-[821px]:w-80`}
      >
        <div className="border-b px-3 py-2">
          <div className="mb-2 flex items-center justify-between">
            <h1 className="text-lg font-semibold">
              <Trans>Messages</Trans>
            </h1>
            <Button
              variant={showDone ? "secondary" : "ghost"}
              size="sm"
              className="min-h-11"
              onClick={() => {
                setShowDone((value) => !value);
                setSelectedId(null);
              }}
            >
              {showDone ? t`Inbox` : t`Done`}
            </Button>
          </div>
          {providers.size > 1 && (
            <div className="flex gap-1">
              {(["ALL", "SLACK", "TEAMS"] as const)
                .filter((option) => option === "ALL" || providers.has(option))
                .map((option) => (
                  <Button
                    key={option}
                    variant={source === option ? "secondary" : "ghost"}
                    size="sm"
                    className="min-h-11"
                    onClick={() => {
                      setSource(option);
                      setSelectedId(null);
                      setActiveIndex(0);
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
          )}
        </div>
        <LoadingContent loading={isLoading} error={error}>
          {connected.length === 0 ? (
            <p className="px-4 py-6 text-sm text-muted-foreground">
              <Trans>
                Connect Slack or Teams in Settings to see your conversations
                here.
              </Trans>
            </p>
          ) : (
            <div
              className="min-h-0 flex-1 overflow-y-auto pb-24"
              role="listbox"
              aria-label={t`Conversations`}
            >
              {conversations.map((conversation, index) => (
                <ConversationRow
                  key={conversation.id}
                  conversation={conversation}
                  selected={selectedId === conversation.id}
                  active={activeIndex === index}
                  showWorkspace={
                    connected.filter(
                      (item) => item.provider === conversation.provider,
                    ).length > 1
                  }
                  onOpen={() => {
                    setActiveIndex(index);
                    openConversation(conversation.id);
                  }}
                />
              ))}
              {conversations.length === 0 && (
                <p className="px-4 py-6 text-sm text-muted-foreground">
                  <Trans>No conversations yet.</Trans>
                </p>
              )}
            </div>
          )}
        </LoadingContent>
      </section>
      <section
        className={`${selectedId ? "flex" : "hidden"} min-w-0 flex-1 flex-col min-[821px]:flex`}
      >
        {selectedId ? (
          <ChatReader
            key={selectedId}
            emailAccountId={emailAccountId}
            conversationId={selectedId}
            onBack={() => setSelectedId(null)}
            onDone={(done) => setDone(selectedId, done)}
            onUnread={() => markUnread(selectedId)}
          />
        ) : (
          <div className="flex flex-1 items-center justify-center text-sm text-muted-foreground">
            <Trans>Select a conversation</Trans>
          </div>
        )}
      </section>
    </div>
  );
}

function ConversationRow({
  conversation,
  selected,
  active,
  showWorkspace,
  onOpen,
}: {
  conversation: Conversation;
  selected: boolean;
  active: boolean;
  showWorkspace: boolean;
  onOpen: () => void;
}) {
  const { t } = useLingui();
  const unread = conversation.unreadCount > 0;
  return (
    <button
      type="button"
      role="option"
      aria-selected={selected}
      data-active={active}
      className={`min-h-20 w-full border-b px-4 py-3 text-left hover:bg-muted/50 ${selected || active ? "bg-muted" : ""}`}
      onClick={onOpen}
    >
      <span className="flex items-center gap-2">
        <span
          className={`size-2 shrink-0 rounded-full ${unread ? "bg-blue-500" : "bg-transparent"}`}
        />
        <span
          className={`min-w-0 flex-1 truncate text-sm ${unread ? "font-semibold" : ""}`}
        >
          {conversation.name || t`Unnamed conversation`}
        </span>
        {(conversation.lastMessage?.sentAt || conversation.lastMessageAt) && (
          <time className="shrink-0 text-xs text-muted-foreground">
            {chatRowTime(
              conversation.lastMessage?.sentAt || conversation.lastMessageAt!,
            )}
          </time>
        )}
      </span>
      <span className="mt-1 flex items-center gap-2 pl-4">
        <span className="min-w-0 flex-1 truncate text-sm text-muted-foreground">
          {chatLastLine(conversation.lastMessage, conversation.kind)}
        </span>
        <span className="shrink-0 text-xs text-muted-foreground">
          {conversation.provider === "SLACK" ? "Slack" : "Teams"}
          {showWorkspace && conversation.workspaceName
            ? ` · ${conversation.workspaceName}`
            : ""}
        </span>
      </span>
      {conversation.syncError && (
        <span className="mt-1 block pl-4 text-xs text-amber-600">
          <Trans>The latest read failed. Showing stored messages.</Trans>
        </span>
      )}
    </button>
  );
}

function ChatReader({
  emailAccountId,
  conversationId,
  onBack,
  onDone,
  onUnread,
}: {
  emailAccountId: string;
  conversationId: string;
  onBack: () => void;
  onDone: (done: boolean) => void;
  onUnread: () => void;
}) {
  const { t } = useLingui();
  const [olderPages, setOlderPages] = useState<Message[][]>([]);
  const [nextBefore, setNextBefore] =
    useState<GetChatReadConversationResponse["position"]>(null);
  const [hasMore, setHasMore] = useState(true);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const scrollRef = useRef<HTMLDivElement>(null);
  const previousHeight = useRef<number | null>(null);
  const didInitialScroll = useRef(false);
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
    {
      refreshInterval: () => shouldChatRefresh(document.hidden),
      revalidateOnFocus: true,
      keepPreviousData: true,
    },
  );
  const conversation = data?.conversation;
  const messages = mergeChatPages(olderPages.flat(), data?.messages ?? []);
  const senderNames = new Map(Object.entries(data?.senderNames ?? {}));
  messages.forEach((message) => {
    if (message.senderId && message.senderName) {
      senderNames.set(message.senderId, message.senderName);
    }
  });

  useLayoutEffect(() => {
    const element = scrollRef.current;
    if (!element) return;
    if (previousHeight.current !== null) {
      element.scrollTop += element.scrollHeight - previousHeight.current;
      previousHeight.current = null;
    } else if (olderPages.length === 0 && !didInitialScroll.current) {
      element.scrollTop = element.scrollHeight;
      didInitialScroll.current = true;
    }
  }, [data, olderPages]);

  const loadOlder = async () => {
    const position = nextBefore ?? data?.position;
    if (!position || loadingOlder) return;
    setLoadingOlder(true);
    previousHeight.current = scrollRef.current?.scrollHeight ?? null;
    try {
      const cursor = new URLSearchParams({
        before: position.sentAt.toISOString(),
        beforeId: position.id,
      });
      const response = await fetchWithAccount({
        url: `/api/chat-read/conversations/${conversationId}?${cursor}`,
        emailAccountId,
      });
      if (!response.ok) throw new Error("Failed to load older messages");
      const page = (await response.json()) as GetChatReadConversationResponse;
      setOlderPages((pages) => [page.messages, ...pages]);
      setNextBefore(page.position);
      setHasMore(page.hasMore);
    } finally {
      setLoadingOlder(false);
      if (!scrollRef.current) previousHeight.current = null;
    }
  };

  return (
    <LoadingContent loading={isLoading} error={error}>
      <div className="flex min-h-0 flex-1 flex-col">
        <div className="flex min-h-14 items-center gap-1 border-b px-2">
          <Button
            variant="ghost"
            size="icon"
            className="min-h-11 min-w-11 min-[821px]:hidden"
            onClick={onBack}
            aria-label={t`Back`}
          >
            <ArrowLeftIcon className="size-4" />
          </Button>
          <span className="min-w-0 flex-1 truncate px-2 font-medium">
            {conversation?.name || t`Conversation`}
          </span>
          {conversation && (
            <>
              <Button
                variant="ghost"
                className="min-h-11"
                onClick={() => onDone(!conversation.isDone)}
              >
                <CheckIcon className="size-4" />
                {conversation.isDone ? t`Restore` : t`Done`}
              </Button>
              <Button variant="ghost" className="min-h-11" onClick={onUnread}>
                <MailIcon className="size-4" />
                <Trans>Mark unread</Trans>
              </Button>
            </>
          )}
          {conversation?.openUrl && (
            <Button asChild variant="ghost" className="min-h-11">
              <a href={conversation.openUrl} target="_blank" rel="noreferrer">
                <ExternalLinkIcon className="size-4" />
                {conversation.provider === "SLACK"
                  ? t`Open in Slack`
                  : t`Open in Teams`}
              </a>
            </Button>
          )}
        </div>
        {conversation?.syncError && (
          <p className="border-b px-4 py-2 text-xs text-amber-600">
            <Trans>The latest read failed. Showing stored messages.</Trans>
          </p>
        )}
        <div
          ref={scrollRef}
          className="min-h-0 flex-1 overflow-y-auto px-4 py-3 pb-24"
          onScroll={(event) => {
            if (event.currentTarget.scrollTop === 0 && hasMore) loadOlder();
          }}
        >
          {hasMore && data?.position && (
            <div className="mb-3 text-center">
              <Button
                variant="ghost"
                size="sm"
                className="min-h-11"
                disabled={loadingOlder}
                onClick={loadOlder}
              >
                {loadingOlder
                  ? t`Loading older messages…`
                  : t`Load older messages`}
              </Button>
            </div>
          )}
          {messages.map((message, index) => {
            const previous = messages[index - 1];
            const newDay =
              !previous || dayKey(previous.sentAt) !== dayKey(message.sentAt);
            const grouped =
              !newDay &&
              previous?.senderId === message.senderId &&
              new Date(message.sentAt).getTime() -
                new Date(previous.sentAt).getTime() <=
                5 * 60_000;
            return (
              <Fragment key={message.id}>
                {newDay && (
                  <div className="my-4 flex items-center gap-3 text-xs text-muted-foreground">
                    <span className="h-px flex-1 bg-border" />
                    {new Date(message.sentAt).toLocaleDateString([], {
                      weekday: "long",
                      month: "long",
                      day: "numeric",
                    })}
                    <span className="h-px flex-1 bg-border" />
                  </div>
                )}
                <div
                  className={`${grouped ? "mt-1" : "mt-3"} flex ${message.isOwn ? "justify-end" : "justify-start"}`}
                >
                  <div
                    className={`max-w-[85%] rounded-2xl px-3 py-2 ${message.isOwn ? "bg-primary text-primary-foreground" : "bg-muted"}`}
                  >
                    {!grouped && (
                      <div className="mb-1 flex gap-2 text-xs opacity-70">
                        <span>
                          {message.isOwn
                            ? t`You`
                            : message.senderName || t`Unknown sender`}
                        </span>
                        <time>
                          {new Date(message.sentAt).toLocaleTimeString([], {
                            hour: "numeric",
                            minute: "2-digit",
                          })}
                        </time>
                      </div>
                    )}
                    {message.threadId && (
                      <div className="mb-1 text-xs opacity-70">
                        <Trans>Thread reply</Trans>
                      </div>
                    )}
                    <p className="whitespace-pre-wrap break-words text-sm">
                      {chatMessageTokens(message.text, senderNames).map(
                        (token, tokenIndex) =>
                          token.type === "bold" ? (
                            <strong key={tokenIndex}>{token.text}</strong>
                          ) : token.type === "link" ? (
                            <a
                              key={tokenIndex}
                              href={token.href}
                              target="_blank"
                              rel="noreferrer"
                              className="underline"
                            >
                              {token.text}
                            </a>
                          ) : (
                            <Fragment key={tokenIndex}>{token.text}</Fragment>
                          ),
                      )}
                    </p>
                  </div>
                </div>
              </Fragment>
            );
          })}
          {messages.length === 0 && (
            <p className="text-sm text-muted-foreground">
              <Trans>No messages synced for this conversation yet.</Trans>
            </p>
          )}
        </div>
      </div>
    </LoadingContent>
  );
}

function dayKey(value: string | Date): string {
  return new Date(value).toDateString();
}

import { useCallback, useEffect, useRef, useState } from "react";
import { callData, ToolRefused } from "../../api";
import { InlineCard, type CardRow } from "../../card";
import type {
  ViewerChatMessage,
  ViewerChatRow,
  ViewerConversationPage,
  ViewerConversationState,
  ViewerCursor,
  ViewerMessagesPage,
} from "../../contract";
import { formatWhen } from "../../format";
import type { Key } from "../../i18n";
import { type Loaded, useLoad, useViewer } from "../../state";
import { Button, Notice, Skeleton } from "../../ui";
import type { ViewDef } from "../registry";

export const messages: ViewDef = {
  id: "messages",
  label: "messages",
  icon: "messages",
  Inline: MessagesInline,
  Full: MessagesFull,
};

type ChatAction = "read" | "unread" | "done" | "restore";

function MessagesInline() {
  const { nav } = useViewer();
  return nav.itemId && nav.accountId ? (
    <OpenConversationCard
      accountId={nav.accountId}
      conversationId={nav.itemId}
    />
  ) : (
    <MessagesCard />
  );
}

function MessagesCard() {
  const viewer = useViewer();
  const { host, t, locale, timeZone, nav } = viewer;
  const load = useLoad<ViewerMessagesPage>(async () => {
    const page = await callData<ViewerMessagesPage>(host, "viewer_messages", {
      limit: 4,
      ...(nav.query ? { query: nav.query } : {}),
    });
    viewer.learn(page);
    return page;
  }, `messages-inline:${nav.query}`);
  const page = load.data;
  const rows: CardRow[] = (page?.rows ?? []).map((row) => ({
    key: row.id,
    primary: row.title,
    secondary: row.detail,
    meta: formatWhen(row.at, locale, timeZone),
    unread: row.unread,
    ravenPath: chatPath(row.id),
    accountId: row.emailAccountId,
    onOpen: () =>
      viewer.openFull({
        place: "messages",
        itemId: row.id,
        accountId: row.emailAccountId,
      }),
  }));
  return (
    <InlineCard
      title={t("messages")}
      loading={load.loading}
      error={load.error}
      onRetry={load.reload}
      empty={page?.failedAccounts.length ? "" : listEmpty(page, t)}
      rows={rows}
      openAll={() => viewer.openFull({ place: "messages", itemId: null })}
      ravenPath="/mail/chats"
      ravenAccountId={page?.rows[0]?.emailAccountId ?? null}
      notice={page ? <ListNotices page={page} onRetry={load.reload} /> : null}
    />
  );
}

/** The conversation that was asked for, as one row of the card; opening it here marks nothing. */
function OpenConversationCard({
  accountId,
  conversationId,
}: {
  accountId: string;
  conversationId: string;
}) {
  const viewer = useViewer();
  const { host, t, locale, timeZone } = viewer;
  const load = useLoad<ViewerConversationPage>(async () => {
    const page = await callData<ViewerConversationPage>(
      host,
      "viewer_conversation",
      { emailAccountId: accountId, conversationId },
    );
    viewer.learn(page);
    return page;
  }, `conversation-inline:${accountId}:${conversationId}`);
  const page = load.data;
  const last = page?.messages.at(-1);
  const rows: CardRow[] =
    page && page.status === "ok"
      ? [
          {
            key: conversationId,
            primary: page.name,
            secondary: last ? partsText(last.parts) : "",
            meta: formatWhen(last?.at, locale, timeZone),
            unread: page.unread,
            ravenPath: chatPath(conversationId),
            accountId,
            onOpen: () =>
              viewer.openFull({
                place: "messages",
                itemId: conversationId,
                accountId,
              }),
          },
        ]
      : [];
  return (
    <InlineCard
      title={t("messages")}
      loading={load.loading}
      error={load.error}
      onRetry={load.reload}
      empty={conversationEmpty(page, t)}
      rows={rows}
      openAll={() =>
        viewer.openFull({
          place: "messages",
          itemId: conversationId,
          accountId,
        })
      }
      ravenPath={chatPath(conversationId)}
      ravenAccountId={accountId}
      notice={page ? <ConversationNotices page={page} /> : null}
    />
  );
}

function MessagesFull() {
  const viewer = useViewer();
  const { host, nav } = viewer;
  const list = useLoad<ViewerMessagesPage>(async () => {
    const page = await callData<ViewerMessagesPage>(host, "viewer_messages", {
      ...(nav.query ? { query: nav.query } : {}),
    });
    viewer.learn(page);
    return page;
  }, `messages:${nav.query}`);
  // This component stays mounted after Back, so an answer that lands later
  // reads the list from here; the list a closed conversation holds is out of date.
  const listNow = useRef(list);
  listNow.current = list;
  const updateList = useCallback(
    (change: (page: ViewerMessagesPage) => ViewerMessagesPage) => {
      const current = listNow.current;
      current.set((page) => (page ? change(page) : page));
      // A load on its way would bring the old state back; a newer load replaces it.
      if (current.loading) current.reload();
    },
    [],
  );
  const openId = nav.itemId;
  const row = list.data?.rows.find((item) => item.id === openId);
  const accountId = nav.accountId ?? row?.emailAccountId ?? null;
  if (openId && accountId)
    return (
      <Conversation
        key={`${accountId}:${openId}`}
        accountId={accountId}
        conversationId={openId}
        updateList={updateList}
      />
    );
  return (
    <MessagesList
      list={list}
      missing={Boolean(openId && !accountId && list.data && !row)}
    />
  );
}

function MessagesList({
  list,
  missing,
}: {
  list: Loaded<ViewerMessagesPage>;
  missing: boolean;
}) {
  const viewer = useViewer();
  const { t, locale, timeZone, nav } = viewer;
  const page = list.data;
  if (list.loading && !page) return <Skeleton rows={6} />;
  if (list.error || !page)
    return (
      <Notice
        tone="danger"
        action={<Button onClick={list.reload}>{t("retry")}</Button>}
      >
        {t("loadError")}
      </Notice>
    );
  const rows = page.rows;
  return (
    <div>
      <h2 className="list-title">
        {nav.query ? `${t("search")}: ${nav.query}` : t("messages")}
      </h2>
      <ListNotices page={page} onRetry={list.reload} />
      {missing ? <Notice>{t("conversationNotAvailable")}</Notice> : null}
      {!rows.length && !page.failedAccounts.length ? (
        <p className="muted">{listEmpty(page, t)}</p>
      ) : null}
      <ul className="list">
        {rows.map((row) => (
          <li key={row.id}>
            <button
              type="button"
              className="row"
              onClick={() =>
                viewer.go({ itemId: row.id, accountId: row.emailAccountId })
              }
            >
              {row.unread ? (
                <span className="dot" role="img" aria-label={t("unread")} />
              ) : (
                <span className="dot dot-empty" aria-hidden="true" />
              )}
              <span className="row-main">
                <span className={`row-primary ${row.unread ? "strong" : ""}`}>
                  {row.title}
                </span>
                <span className="row-secondary">{row.detail}</span>
              </span>
              <span className="row-meta">
                {formatWhen(row.at, locale, timeZone)}
              </span>
            </button>
          </li>
        ))}
      </ul>
    </div>
  );
}

function Conversation({
  accountId,
  conversationId,
  updateList,
}: {
  accountId: string;
  conversationId: string;
  updateList: (
    change: (page: ViewerMessagesPage) => ViewerMessagesPage,
  ) => void;
}) {
  const viewer = useViewer();
  const { host, t, locale, timeZone, permissions } = viewer;
  const [history, setHistory] = useState<{
    messages: ViewerChatMessage[];
    older: ViewerCursor | null;
    hasOlder: boolean;
    loaded: boolean;
  }>({ messages: [], older: null, hasOlder: false, loaded: false });
  const [olderBusy, setOlderBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const marked = useRef(false);
  const marking = useRef<Promise<unknown> | null>(null);
  const load = useLoad<ViewerConversationPage>(async () => {
    const page = await callData<ViewerConversationPage>(
      host,
      "viewer_conversation",
      { emailAccountId: accountId, conversationId },
    );
    viewer.learn(page);
    return page;
  }, `conversation:${accountId}:${conversationId}`);
  const page = load.data;

  // Unread only: a search also lists done conversations, so this never adds or
  // removes a row.
  const markUnread = useCallback(
    (unread: boolean) =>
      updateList((current) => ({
        ...current,
        rows: current.rows.map((item) =>
          item.id === conversationId ? { ...item, unread } : item,
        ),
      })),
    [updateList, conversationId],
  );

  // Opening marks it read once; Older messages, Try again and a repeated host
  // result are not a new opening, so the guard stays set for this conversation.
  useEffect(() => {
    if (marked.current || !page || page.status !== "ok" || !permissions.write)
      return;
    marked.current = true;
    marking.current = callData<ViewerConversationState>(
      host,
      "viewer_conversation_action",
      { emailAccountId: accountId, conversationId, action: "read" },
    )
      .then((state) => {
        if (state.status === "ok") markUnread(state.unread);
      })
      .catch(() => undefined);
  }, [page, permissions.write, host, accountId, conversationId, markUnread]);

  useEffect(() => {
    // Ids only: the text reaches the model through the tools that mark it as others'.
    viewer.tellModel(
      `The person has a chat conversation open in the Raven Elite viewer (id ${conversationId}, mailbox ${accountId}).`,
    );
  }, [conversationId, accountId, viewer]);

  const olderCursor = history.loaded ? history.older : (page?.older ?? null);
  const hasOlder = history.loaded
    ? history.hasOlder
    : (page?.hasOlder ?? false);
  const allMessages = [...history.messages, ...(page?.messages ?? [])];

  const loadOlder = async () => {
    if (!olderCursor) return;
    setOlderBusy(true);
    setNotice(null);
    try {
      const next = await callData<ViewerConversationPage>(
        host,
        "viewer_conversation",
        {
          emailAccountId: accountId,
          conversationId,
          before: olderCursor.sentAt,
          beforeId: olderCursor.id,
        },
      );
      setHistory((current) => ({
        messages: [...next.messages, ...current.messages],
        older: next.older,
        hasOlder: next.hasOlder,
        loaded: true,
      }));
    } catch {
      setNotice(t("loadError"));
    }
    setOlderBusy(false);
  };

  const rowFromPage = (unread: boolean): ViewerChatRow => {
    const last = page?.messages.at(-1);
    return {
      id: conversationId,
      title: page?.name ?? "",
      detail: last ? partsText(last.parts) : "",
      at: last?.at ?? null,
      link: chatPath(conversationId),
      emailAccountId: accountId,
      unread,
    };
  };

  const applyToList = (state: ViewerConversationState) => {
    updateList((current) => {
      const exists = current.rows.some((item) => item.id === conversationId);
      let rows: ViewerChatRow[];
      if (state.isDone)
        rows = current.rows.filter((item) => item.id !== conversationId);
      else if (!exists)
        rows = [...current.rows, rowFromPage(state.unread)].sort((a, b) =>
          (b.at ?? "").localeCompare(a.at ?? ""),
        );
      else
        rows = current.rows.map((item) =>
          item.id === conversationId ? { ...item, unread: state.unread } : item,
        );
      return { ...current, rows };
    });
  };

  const act = async (
    action: ChatAction,
    undoAction: ChatAction,
    labelKey: Key,
  ) => {
    setNotice(null);
    // Mark unread waits for a mark-read still on its way, so it ends as unread.
    await marking.current;
    try {
      const state = await callData<ViewerConversationState>(
        host,
        "viewer_conversation_action",
        { emailAccountId: accountId, conversationId, action },
      );
      if (state.status !== "ok") {
        setNotice(t("conversationNotAvailable"));
        return;
      }
      if (action === "unread" && !state.unread) {
        markUnread(state.unread);
        setNotice(t("stayedRead"));
        return;
      }
      applyToList(state);
      viewer.go({ itemId: null });
      viewer.undo.offer({
        label: t(labelKey),
        revert: async () => {
          const back = await callData<ViewerConversationState>(
            host,
            "viewer_conversation_action",
            { emailAccountId: accountId, conversationId, action: undoAction },
          );
          if (back.status !== "ok")
            throw new ToolRefused("The undo was refused");
          applyToList(back);
        },
      });
    } catch {
      setNotice(t("actionFailed"));
    }
  };

  if (load.loading && !page) return <Skeleton rows={6} />;
  if (load.error || !page)
    return (
      <Notice
        tone="danger"
        action={<Button onClick={load.reload}>{t("retry")}</Button>}
      >
        {t("loadError")}
      </Notice>
    );
  if (page.status !== "ok")
    return (
      <div className="detail">
        <Button kind="quiet" onClick={() => viewer.go({ itemId: null })}>
          {t("back")}
        </Button>
        <Notice>{conversationEmpty(page, t)}</Notice>
      </div>
    );

  const answerLabel =
    page.answerUrl && page.provider === "TEAMS"
      ? t("answerInTeams")
      : page.answerUrl
        ? t("answerInSlack")
        : t("openInRaven");
  const openAnswer = () =>
    viewer.openLink(
      page.answerUrl ?? viewer.ravenUrl(accountId, chatPath(conversationId)),
    );

  return (
    <div className="reader">
      <div className="reader-bar">
        <Button kind="quiet" onClick={() => viewer.go({ itemId: null })}>
          {t("back")}
        </Button>
        <Button kind="primary" onClick={openAnswer}>
          {answerLabel}
        </Button>
      </div>
      <h2 className="reader-subject">{page.name}</h2>
      <ConversationNotices page={page} />
      {notice ? <Notice tone="danger">{notice}</Notice> : null}
      {permissions.write ? (
        <div
          className="reader-actions"
          role="toolbar"
          aria-label={t("messages")}
        >
          {page.isDone ? (
            <Button onClick={() => act("restore", "done", "restored")}>
              {t("restore")}
            </Button>
          ) : (
            <Button onClick={() => act("done", "restore", "markedDone")}>
              {t("done")}
            </Button>
          )}
          <Button onClick={() => act("unread", "read", "markedUnread")}>
            {t("markUnread")}
          </Button>
        </div>
      ) : null}
      {hasOlder ? (
        <div className="more">
          <Button onClick={loadOlder} disabled={olderBusy}>
            {olderBusy ? t("loading") : t("olderMessages")}
          </Button>
        </div>
      ) : null}
      {allMessages.map((message) => (
        <article className="message" key={message.id}>
          <header className="message-head">
            <strong>
              {message.sender || (message.isOwn ? t("you") : t("someone"))}
            </strong>
            <span className="muted">
              {formatWhen(message.at, locale, timeZone)}
            </span>
          </header>
          <div className="mail-text">
            {message.parts.map((part, index) =>
              part.type === "link" ? (
                <button
                  key={index}
                  type="button"
                  className="link"
                  onClick={() => viewer.openLink(part.href)}
                >
                  {part.text}
                </button>
              ) : part.type === "bold" ? (
                <strong key={index}>{part.text}</strong>
              ) : (
                <span key={index}>{part.text}</span>
              ),
            )}
          </div>
        </article>
      ))}
    </div>
  );
}

function ListNotices({
  page,
  onRetry,
}: {
  page: ViewerMessagesPage;
  onRetry: () => void;
}) {
  const viewer = useViewer();
  const { t } = viewer;
  const raven = () =>
    viewer.openLink(
      viewer.ravenUrl(page.rows[0]?.emailAccountId ?? null, "/mail/chats"),
    );
  return (
    <>
      {page.status === "chatsOff" ? <Notice>{t("chatsOff")}</Notice> : null}
      {page.status === "noChatLinked" ? (
        <Notice>{t("noChatLinked")}</Notice>
      ) : null}
      {page.failedAccounts.length ? (
        <Notice action={<Button onClick={onRetry}>{t("retry")}</Button>}>
          {t("couldntRead", { list: page.failedAccounts.join(", ") })}
        </Notice>
      ) : null}
      {page.moreMatches ? <Notice>{t("olderMatchesMissing")}</Notice> : null}
      {page.cutByLimit ? (
        <Notice action={<Button onClick={raven}>{t("openInRaven")}</Button>}>
          {t("moreInRaven")}
        </Notice>
      ) : null}
      {page.cut ? <CutNotice onRaven={raven} /> : null}
    </>
  );
}

function ConversationNotices({ page }: { page: ViewerConversationPage }) {
  const viewer = useViewer();
  const { t } = viewer;
  const raven = () =>
    viewer.openLink(
      viewer.ravenUrl(page.emailAccountId, chatPath(page.conversationId)),
    );
  return (
    <>
      {page.syncError ? <Notice>{t("syncFailed")}</Notice> : null}
      {page.cut ? <CutNotice onRaven={raven} /> : null}
    </>
  );
}

function CutNotice({ onRaven }: { onRaven: () => void }) {
  const { t } = useViewer();
  return (
    <Notice action={<Button onClick={onRaven}>{t("openInRaven")}</Button>}>
      {t("chatCutShort")}
    </Notice>
  );
}

function chatPath(conversationId: string) {
  return `/mail/chats?conversationId=${encodeURIComponent(conversationId)}`;
}

function partsText(parts: ViewerChatMessage["parts"]) {
  return parts.map((part) => part.text).join("");
}

function listEmpty(
  page: ViewerMessagesPage | null,
  t: (key: Key) => string,
): string {
  if (page?.status === "chatsOff") return t("chatsOff");
  if (page?.status === "noChatLinked") return t("noChatLinked");
  return t("noMessages");
}

function conversationEmpty(
  page: ViewerConversationPage | null,
  t: (key: Key) => string,
): string {
  if (page?.status === "chatsOff") return t("chatsOff");
  if (page?.status === "notAvailable") return t("conversationNotAvailable");
  return t("noMessages");
}

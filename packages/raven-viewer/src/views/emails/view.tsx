import { useRef, useState } from "react";
import { callData } from "../../api";
import { InlineCard, type CardRow } from "../../card";
import type {
  MailMessage,
  ViewerInboxPage,
  ViewerInboxThread,
} from "../../contract";
import { formatWhen, senderName } from "../../format";
import { type Nav, useLoad, useViewer } from "../../state";
import { Button, Icon, Notice, Skeleton } from "../../ui";
import type { ViewDef } from "../registry";
import { newSeed, type ComposeSeed } from "./compose-seed";
import { Composer } from "./composer";
import {
  finishDraft,
  hasContent,
  loadAttempt,
  loadDraft,
  loadKeptDraft,
  removeMailboxDraft,
} from "./draft-store";
import { Reader, type ThreadAction } from "./reader";

export const emails: ViewDef = {
  id: "emails",
  label: "emails",
  icon: "emails",
  Inline: EmailsInline,
  Full: EmailsFull,
};

function EmailsInline() {
  const viewer = useViewer();
  const { nav } = viewer;
  return nav.itemId && nav.accountId ? (
    <OpenThreadCard accountId={nav.accountId} threadId={nav.itemId} />
  ) : (
    <InboxCard />
  );
}

function InboxCard() {
  const viewer = useViewer();
  const { host, t, locale, timeZone, nav } = viewer;
  const load = useLoad<ViewerInboxPage>(async () => {
    const page = await callData<ViewerInboxPage>(host, "viewer_inbox", {
      limit: 4,
      ...inboxArgs(nav),
    });
    viewer.learn(page);
    return page;
  }, `inbox-inline:${nav.query}:${nav.folder}:${nav.labelId}:${nav.accountId}`);
  const rows: CardRow[] = (load.data?.threads ?? []).map((thread) => ({
    key: `${thread.emailAccountId}:${thread.id}`,
    primary: senderName(thread.from),
    secondary: thread.subject,
    meta: formatWhen(thread.date, locale, timeZone),
    unread: thread.unread,
    ravenPath: `/mail?thread-id=${encodeURIComponent(thread.id)}`,
    accountId: thread.emailAccountId,
    onOpen: () =>
      viewer.openFull({
        place: "emails",
        itemId: thread.id,
        accountId: thread.emailAccountId,
      }),
  }));
  return (
    <InlineCard
      title={t("emails")}
      loading={load.loading}
      error={load.error}
      onRetry={load.reload}
      empty={t("noEmails")}
      rows={rows}
      openAll={() => viewer.openFull({ place: "emails", itemId: null })}
      ravenPath="/mail"
      ravenAccountId={load.data?.accounts[0]?.id ?? null}
    />
  );
}

/** The conversation that was asked for, as one row of the card. */
function OpenThreadCard({
  accountId,
  threadId,
}: {
  accountId: string;
  threadId: string;
}) {
  const viewer = useViewer();
  const { host, t, locale, timeZone } = viewer;
  const load = useLoad<{ messages: MailMessage[] }>(
    () =>
      callData<{ messages: MailMessage[] }>(host, "read_mail", {
        emailAccountId: accountId,
        threadId,
      }),
    `thread-inline:${accountId}:${threadId}`,
  );
  const last = load.data?.messages.filter((message) => !message.draftId).at(-1);
  const rows: CardRow[] = last
    ? [
        {
          key: threadId,
          primary: senderName(last.from),
          secondary: last.subject,
          meta: formatWhen(last.date, locale, timeZone),
          unread: last.unread,
          ravenPath: `/mail?thread-id=${encodeURIComponent(threadId)}`,
          accountId,
          onOpen: () =>
            viewer.openFull({ place: "emails", itemId: threadId, accountId }),
        },
      ]
    : [];
  return (
    <InlineCard
      title={t("emails")}
      loading={load.loading}
      error={load.error}
      onRetry={load.reload}
      empty={t("noEmails")}
      rows={rows}
      openAll={() =>
        viewer.openFull({ place: "emails", itemId: threadId, accountId })
      }
      ravenPath={`/mail?thread-id=${encodeURIComponent(threadId)}`}
      ravenAccountId={accountId}
    />
  );
}

/** What the inbox list is asked for: the search words, a folder or label, one mailbox. */
function inboxArgs(nav: Nav) {
  return {
    ...(nav.query ? { query: nav.query } : {}),
    ...(nav.folder ? { folder: nav.folder } : {}),
    ...(nav.labelId ? { labelId: nav.labelId } : {}),
  };
}

function EmailsFull() {
  const viewer = useViewer();
  const { host, t, locale, timeZone, nav } = viewer;
  const [threads, setThreads] = useState<ViewerInboxThread[]>([]);
  const [tokens, setTokens] = useState<Record<string, string>>({});
  const [accounts, setAccounts] = useState<ViewerInboxPage["accounts"]>([]);
  const [failed, setFailed] = useState<string[]>([]);
  const [more, setMore] = useState({ busy: false, error: false });
  const [composer, setComposer] = useState<ComposeSeed | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const stored = useRef(loadDraft());
  const listKey = `${nav.query}:${nav.folder}:${nav.labelId}`;
  const listKeyNow = useRef(listKey);
  listKeyNow.current = listKey;

  const load = useLoad<ViewerInboxPage>(async () => {
    const page = await callData<ViewerInboxPage>(
      host,
      "viewer_inbox",
      inboxArgs(nav),
    );
    viewer.learn(page);
    setThreads(page.threads);
    setTokens(page.pageTokens);
    setAccounts(page.accounts);
    setFailed(page.failedAccounts);
    return page;
  }, `inbox:${nav.query}:${nav.folder}:${nav.labelId}`);

  const loadMore = async () => {
    setMore({ busy: true, error: false });
    try {
      const page = await callData<ViewerInboxPage>(host, "viewer_inbox", {
        pageTokens: tokens,
        ...inboxArgs(nav),
      });
      setThreads((current) =>
        [
          ...current,
          ...page.threads.filter(
            (item) =>
              !current.some(
                (existing) =>
                  existing.id === item.id &&
                  existing.emailAccountId === item.emailAccountId,
              ),
          ),
        ].sort((a, b) => b.date.localeCompare(a.date)),
      );
      setTokens(page.pageTokens);
      setFailed(page.failedAccounts);
      setMore({ busy: false, error: false });
    } catch {
      setMore({ busy: false, error: true });
    }
  };

  const change = (
    thread: { id: string; accountId: string },
    action: ThreadAction,
    undoAction: ThreadAction,
  ) => {
    const apply = async (act: ThreadAction) => {
      await callData(host, "change_mail", {
        emailAccountId: thread.accountId,
        threadId: thread.id,
        action: act,
      });
    };
    const same = (item: ViewerInboxThread) =>
      item.id === thread.id && item.emailAccountId === thread.accountId;
    const before = threads.find(same);
    const listThen = listKey;
    setThreads((current) => applyLocal(current, thread, action));
    if (action === "archive") viewer.go({ itemId: null });
    // Only this conversation is put back, and in its place by date; other
    // changes made since stay as they are.
    const putBack = (undoneAs: ThreadAction) =>
      setThreads((current) => {
        // Another list (a search, a folder) is on screen now: it loads afresh.
        if (!before || listKeyNow.current !== listThen) return current;
        if (undoneAs === "unarchive")
          return current.some(same)
            ? current
            : [...current, before].sort((a, b) => b.date.localeCompare(a.date));
        return current.map((item) =>
          same(item) ? { ...item, unread: before.unread } : item,
        );
      });
    apply(action).then(
      () =>
        viewer.undo.offer({
          label: t(labelOf(action)),
          revert: async () => {
            await apply(undoAction);
            putBack(undoAction);
          },
        }),
      () => {
        putBack(action === "archive" ? "unarchive" : "read");
        setNotice(t("loadError"));
      },
    );
  };

  const openThread = nav.itemId;
  const accountId = nav.accountId ?? accounts[0]?.id ?? null;
  const summary = threads.find(
    (item) => item.id === openThread && item.emailAccountId === accountId,
  );

  if (composer)
    return (
      <Composer
        key={composer.key}
        seed={composer}
        from={
          accounts.find((account) => account.id === composer.emailAccountId)
            ?.email
        }
        onClose={() => {
          stored.current = loadDraft();
          setComposer(null);
        }}
        onSent={() => {
          stored.current = null;
        }}
      />
    );

  const wide = (
    <div className={`split ${openThread ? "split-open" : ""}`}>
      <div className="split-list">
        <div className="list-bar">
          <h2 className="list-title">
            {nav.query
              ? `${t("search")}: ${nav.query}`
              : nav.folder || nav.labelId
                ? t("emails")
                : t("inbox")}
          </h2>
          <Button
            kind="primary"
            onClick={() =>
              setComposer(newSeed(accountId ?? accounts[0]?.id ?? ""))
            }
            disabled={!accountId && !accounts.length}
          >
            <Icon name="plus" />
            <span className="btn-text">{t("newMail")}</span>
          </Button>
        </div>
        {stored.current && hasContent(stored.current) && !nav.query ? (
          <Notice
            action={
              <>
                <Button
                  onClick={() => {
                    setComposer(stored.current);
                  }}
                >
                  {t("continueDraft")}
                </Button>
                <Button
                  kind="quiet"
                  disabled={Boolean(loadAttempt(stored.current.key))}
                  onClick={() => {
                    if (stored.current) {
                      const current =
                        loadKeptDraft(stored.current.key) ?? stored.current;
                      finishDraft(current.key, "discarded");
                      removeMailboxDraft(host, current);
                    }
                    stored.current = loadDraft();
                    load.reload();
                  }}
                >
                  {t("discard")}
                </Button>
              </>
            }
          >
            {t("draftWaiting")}
          </Notice>
        ) : null}
        {notice ? <Notice tone="danger">{notice}</Notice> : null}
        {failed.length ? (
          <Notice action={<Button onClick={load.reload}>{t("retry")}</Button>}>
            {t("couldntRead", { list: failed.join(", ") })}
          </Notice>
        ) : null}
        {load.loading && !threads.length ? <Skeleton rows={6} /> : null}
        {load.error ? (
          <Notice
            tone="danger"
            action={<Button onClick={load.reload}>{t("retry")}</Button>}
          >
            {t("loadError")}
          </Notice>
        ) : null}
        {!load.loading && !load.error && !threads.length ? (
          <p className="muted">{t("noEmails")}</p>
        ) : null}
        <ul className="list">
          {threads.map((thread) => (
            <li key={`${thread.emailAccountId}:${thread.id}`}>
              <button
                type="button"
                className={`row ${
                  thread.id === openThread &&
                  thread.emailAccountId === accountId
                    ? "row-active"
                    : ""
                }`}
                aria-current={thread.id === openThread ? "true" : undefined}
                onClick={() =>
                  viewer.go({
                    itemId: thread.id,
                    accountId: thread.emailAccountId,
                  })
                }
              >
                {thread.unread ? (
                  <span className="dot" role="img" aria-label={t("unread")} />
                ) : (
                  <span className="dot dot-empty" aria-hidden="true" />
                )}
                <span className="row-main">
                  <span
                    className={`row-primary ${thread.unread ? "strong" : ""}`}
                  >
                    {senderName(thread.from)}
                  </span>
                  <span className="row-secondary">{thread.subject}</span>
                  <span className="row-preview">{thread.snippet}</span>
                  {accounts.length > 1 ? (
                    <span className="badge" title={t("mailbox")}>
                      {thread.mailbox}
                    </span>
                  ) : null}
                </span>
                <span className="row-meta">
                  {formatWhen(thread.date, locale, timeZone)}
                </span>
              </button>
            </li>
          ))}
        </ul>
        {Object.keys(tokens).length ? (
          <div className="more">
            <Button onClick={() => loadMore()} disabled={more.busy}>
              {more.busy ? t("loading") : t("more")}
            </Button>
            {more.error ? (
              <span className="muted">{t("loadError")}</span>
            ) : null}
          </div>
        ) : null}
      </div>
      <div className="split-reader">
        {openThread && accountId ? (
          <Reader
            key={`${accountId}:${openThread}`}
            accountId={accountId}
            threadId={openThread}
            summary={summary}
            onBack={() => viewer.go({ itemId: null })}
            onCompose={setComposer}
            onChange={(action, undoAction) =>
              change({ id: openThread, accountId }, action, undoAction)
            }
          />
        ) : (
          <p className="muted split-empty">{t("pickConversation")}</p>
        )}
      </div>
    </div>
  );
  return wide;
}

function applyLocal(
  threads: ViewerInboxThread[],
  target: { id: string; accountId: string },
  action: ThreadAction,
) {
  const same = (item: ViewerInboxThread) =>
    item.id === target.id && item.emailAccountId === target.accountId;
  if (action === "archive") return threads.filter((item) => !same(item));
  if (action === "read" || action === "unread")
    return threads.map((item) =>
      same(item) ? { ...item, unread: action === "unread" } : item,
    );
  return threads;
}

function labelOf(action: ThreadAction) {
  if (action === "archive") return "archived" as const;
  if (action === "read") return "markedRead" as const;
  if (action === "unread") return "markedUnread" as const;
  return "undone" as const;
}

import { useEffect, useRef, useState } from "react";
import { callData } from "../../api";
import { InlineCard, type CardRow } from "../../card";
import type { ViewerInboxPage, ViewerInboxThread } from "../../contract";
import { formatWhen, senderName } from "../../format";
import { useLoad, useViewer } from "../../state";
import { Button, Icon, Notice, Skeleton } from "../../ui";
import type { ViewDef } from "../registry";
import { newSeed, type ComposeSeed } from "./compose-seed";
import { Composer } from "./composer";
import { forgetDraft, hasContent, loadDraft } from "./draft-store";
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
  const { host, t, locale, timeZone, nav } = viewer;
  const load = useLoad<ViewerInboxPage>(async () => {
    const page = await callData<ViewerInboxPage>(host, "viewer_inbox", {
      limit: 4,
      ...(nav.query ? { query: nav.query } : {}),
    });
    viewer.learn(page);
    return page;
  }, `inbox-inline:${nav.query}`);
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

  const load = useLoad<ViewerInboxPage>(async () => {
    const page = await callData<ViewerInboxPage>(host, "viewer_inbox", {
      ...(nav.query ? { query: nav.query } : {}),
    });
    viewer.learn(page);
    setThreads(page.threads);
    setTokens(page.pageTokens);
    setAccounts(page.accounts);
    setFailed(page.failedAccounts);
    return page;
  }, `inbox:${nav.query}`);

  const loadMore = async () => {
    setMore({ busy: true, error: false });
    try {
      const page = await callData<ViewerInboxPage>(host, "viewer_inbox", {
        pageTokens: tokens,
        ...(nav.query ? { query: nav.query } : {}),
      });
      setThreads((current) => [
        ...current,
        ...page.threads.filter(
          (item) =>
            !current.some(
              (existing) =>
                existing.id === item.id &&
                existing.emailAccountId === item.emailAccountId,
            ),
        ),
      ]);
      setTokens(page.pageTokens);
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
    const snapshot = threads;
    setThreads((current) => applyLocal(current, thread, action));
    if (action === "archive") viewer.go({ itemId: null });
    apply(action).then(
      () =>
        viewer.undo.offer({
          label: t(labelOf(action)),
          revert: async () => {
            await apply(undoAction);
            setThreads(snapshot);
          },
        }),
      () => {
        setThreads(snapshot);
        setNotice(t("loadError"));
      },
    );
  };

  const openThread = nav.itemId;
  const accountId = nav.accountId ?? accounts[0]?.id ?? null;
  const summary = threads.find(
    (item) => item.id === openThread && item.emailAccountId === accountId,
  );

  useEffect(() => {
    if (!openThread && !composer)
      viewer.tellModel(
        "The person is looking at their inbox in the Raven Elite viewer.",
      );
  }, [openThread, composer, viewer]);

  if (composer)
    return (
      <Composer
        key={composer.key}
        seed={composer}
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
            {nav.query ? `${t("search")}: ${nav.query}` : t("inbox")}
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
                  onClick={() => {
                    forgetDraft();
                    stored.current = null;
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

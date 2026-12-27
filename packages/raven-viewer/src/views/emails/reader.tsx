import { useEffect, useMemo, useRef } from "react";
import { callData } from "../../api";
import type { MailMessage, ViewerInboxThread } from "../../contract";
import { formatSize, formatWhen, senderName } from "../../format";
import { cleanMailHtml } from "../../sanitize";
import { useLoad, useViewer, type Permissions } from "../../state";
import { Button, Icon, Notice, Skeleton } from "../../ui";
import { forwardSeed, replySeed, type ComposeSeed } from "./compose-seed";

type Thread = {
  emailAccount: { id: string; email: string };
  threadId: string;
  messages: MailMessage[];
  permissions: Permissions;
};

export type ThreadAction = "archive" | "unarchive" | "read" | "unread";

export function Reader({
  accountId,
  threadId,
  summary,
  onBack,
  onCompose,
  onChange,
}: {
  accountId: string;
  threadId: string;
  summary: ViewerInboxThread | undefined;
  onBack: () => void;
  onCompose: (seed: ComposeSeed) => void;
  onChange: (action: ThreadAction, undoAction: ThreadAction) => void;
}) {
  const viewer = useViewer();
  const { host, t, locale, timeZone, permissions } = viewer;
  const load = useLoad<Thread>(async () => {
    const thread = await callData<Thread>(host, "read_mail", {
      emailAccountId: accountId,
      threadId,
    });
    viewer.learn({ permissions: thread.permissions });
    return thread;
  }, `thread:${accountId}:${threadId}`);
  const thread = load.data;

  useEffect(() => {
    // Ids only: what the messages say reaches the model through read_thread.
    viewer.tellModel(
      `The person has an email conversation open in the Raven Elite viewer (mailbox id ${accountId}, thread id ${threadId}). Use read_thread to read it when asked about "this email".`,
    );
  }, [accountId, threadId, viewer]);

  const last = thread?.messages.filter((message) => !message.draftId).at(-1);
  const unread = summary?.unread ?? last?.unread ?? false;
  const ravenPath = `/mail?thread-id=${encodeURIComponent(threadId)}`;

  return (
    <div className="reader">
      <div className="reader-bar">
        <Button kind="quiet" onClick={onBack} aria-label={t("back")}>
          <Icon name="back" />
          <span className="btn-text">{t("back")}</span>
        </Button>
        <Button
          kind="quiet"
          onClick={() => viewer.openLink(viewer.ravenUrl(accountId, ravenPath))}
        >
          <Icon name="open" />
          <span className="btn-text">{t("openInRaven")}</span>
        </Button>
      </div>
      {load.loading && !thread ? <Skeleton rows={5} /> : null}
      {load.error ? (
        <Notice
          tone="danger"
          action={<Button onClick={load.reload}>{t("retry")}</Button>}
        >
          {t("loadError")}
        </Notice>
      ) : null}
      {thread && last ? (
        <>
          <h2 className="reader-subject">{last.subject}</h2>
          <div
            className="reader-actions"
            role="toolbar"
            aria-label={t("emails")}
          >
            <Button
              disabled={!permissions.send && !permissions.write}
              onClick={() =>
                onCompose(replySeed(last, thread.emailAccount, false))
              }
            >
              <Icon name="reply" />
              <span className="btn-text">{t("reply")}</span>
            </Button>
            <Button
              onClick={() =>
                onCompose(replySeed(last, thread.emailAccount, true))
              }
            >
              {t("replyAll")}
            </Button>
            <Button
              onClick={() => onCompose(forwardSeed(last, thread.emailAccount))}
            >
              {t("forward")}
            </Button>
            <Button
              disabled={!permissions.write}
              onClick={() => onChange("archive", "unarchive")}
            >
              <Icon name="archive" />
              <span className="btn-text">{t("archive")}</span>
            </Button>
            <Button
              disabled={!permissions.write}
              onClick={() =>
                unread ? onChange("read", "unread") : onChange("unread", "read")
              }
            >
              {unread ? t("markRead") : t("markUnread")}
            </Button>
          </div>
          {thread.messages.map((message) => (
            <MessageView
              key={message.id}
              message={message}
              locale={locale}
              timeZone={timeZone}
              onLink={(url) => viewer.openLink(url)}
              onRaven={() =>
                viewer.openLink(viewer.ravenUrl(accountId, ravenPath))
              }
            />
          ))}
        </>
      ) : null}
    </div>
  );
}

function MessageView({
  message,
  locale,
  timeZone,
  onLink,
  onRaven,
}: {
  message: MailMessage;
  locale: string;
  timeZone: string | undefined;
  onLink: (url: string) => void;
  onRaven: () => void;
}) {
  const { t } = useViewer();
  const clean = useMemo(
    () => (message.html ? cleanMailHtml(message.html) : null),
    [message.html],
  );
  const attachments = (message.attachments ?? []).filter(
    (item) => !item.inline,
  );
  return (
    <article className="message" aria-label={senderName(message.from)}>
      <header className="message-head">
        <strong>{senderName(message.from)}</strong>
        <span className="muted">
          {formatWhen(message.date, locale, timeZone)}
        </span>
        {message.to ? (
          <span className="muted message-to">
            {t("to")}: {message.to}
          </span>
        ) : null}
        {message.draftId ? <span className="badge">{t("draft")}</span> : null}
      </header>
      {clean?.html ? (
        <MailHtml html={clean.html} onLink={onLink} />
      ) : (
        <div className="mail-text">{message.body || message.snippet}</div>
      )}
      {clean && clean.picturesLeftOut > 0 ? (
        <p className="muted pictures">
          {t("picturesLeftOut")}{" "}
          <button type="button" className="link" onClick={onRaven}>
            {t("showPictures")}
          </button>
        </p>
      ) : null}
      {attachments.length ? (
        <ul className="attachments" aria-label={t("attachments")}>
          {attachments.map((item) => (
            <li key={item.attachmentId}>
              <button type="button" className="chip" onClick={onRaven}>
                <Icon name="attach" />
                <span className="chip-name">{item.filename}</span>
                <span className="muted">{formatSize(item.size)}</span>
              </button>
            </li>
          ))}
        </ul>
      ) : null}
    </article>
  );
}

function MailHtml({
  html,
  onLink,
}: {
  html: string;
  onLink: (url: string) => void;
}) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const element = ref.current;
    if (!element) return;
    // The markup was cleaned by cleanMailHtml: no script, no outside loading.
    element.innerHTML = html;
    const onClick = (event: MouseEvent) => {
      const link = (event.target as HTMLElement).closest("a[data-mail-link]");
      if (!link) return;
      event.preventDefault();
      const href = link.getAttribute("href");
      if (href) onLink(href);
    };
    element.addEventListener("click", onClick);
    return () => element.removeEventListener("click", onClick);
  }, [html, onLink]);
  return <div className="mail-html" ref={ref} />;
}

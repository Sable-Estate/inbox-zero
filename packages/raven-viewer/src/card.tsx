import type { ReactNode } from "react";
import { Button, Notice, Skeleton } from "./ui";
import { useViewer } from "./state";

export type CardRow = {
  key: string;
  primary: string;
  secondary?: string;
  meta?: string;
  unread?: boolean;
  /** The page of Raven Elite this row stands for. */
  ravenPath: string;
  accountId: string | null;
  onOpen: () => void;
};

export const INLINE_ROWS = 4;

/** The small card shown in a conversation: at most four rows and two buttons. */
export function InlineCard({
  title,
  loading,
  error,
  onRetry,
  empty,
  rows,
  openAll,
  ravenPath,
  ravenAccountId,
  notice,
}: {
  title: string;
  loading: boolean;
  error: string | null;
  onRetry: () => void;
  empty: string;
  rows: CardRow[];
  openAll: () => void;
  ravenPath: string;
  ravenAccountId: string | null;
  notice?: ReactNode;
}) {
  const { t, canFullscreen, openLink, ravenUrl } = useViewer();
  const shown = rows.slice(0, INLINE_ROWS);
  return (
    <article className="card" aria-label={title}>
      <h1 className="card-title">{title}</h1>
      {notice}
      {loading && !shown.length ? <Skeleton rows={3} /> : null}
      {error ? (
        <Notice
          tone="danger"
          action={<Button onClick={onRetry}>{t("retry")}</Button>}
        >
          {t("loadError")}
        </Notice>
      ) : null}
      {!loading && !error && !shown.length ? (
        <p className="muted">{empty}</p>
      ) : null}
      <ul className="card-rows">
        {shown.map((row) => (
          <li key={row.key}>
            <button
              type="button"
              className="row"
              onClick={() =>
                canFullscreen
                  ? row.onOpen()
                  : openLink(ravenUrl(row.accountId, row.ravenPath))
              }
            >
              {row.unread ? (
                <span className="dot" role="img" aria-label={t("unread")} />
              ) : null}
              <span className="row-main">
                <span className="row-primary">{row.primary}</span>
                {row.secondary ? (
                  <span className="row-secondary">{row.secondary}</span>
                ) : null}
              </span>
              {row.meta ? <span className="row-meta">{row.meta}</span> : null}
            </button>
          </li>
        ))}
      </ul>
      <div className="card-actions">
        {canFullscreen ? (
          <Button kind="primary" onClick={openAll}>
            {t("open")}
          </Button>
        ) : null}
        <Button
          kind={canFullscreen ? "secondary" : "primary"}
          onClick={() => openLink(ravenUrl(ravenAccountId, ravenPath))}
        >
          {t("openInRaven")}
        </Button>
      </div>
    </article>
  );
}

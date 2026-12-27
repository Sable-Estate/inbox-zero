import { type ComponentType, useEffect } from "react";
import { callData } from "./api";
import { InlineCard, type CardRow } from "./card";
import type { ViewerListPage, ViewerPlace, ViewerRow } from "./contract";
import type { Key } from "./i18n";
import { formatWhen } from "./format";
import { useLoad, useViewer } from "./state";
import { Button, Notice, Skeleton } from "./ui";
import type { ViewDef } from "./views/registry";

/**
 * A place that lists rows and opens one to read; everything else about a row
 * is done in Raven Elite.
 */
export function listPlace({
  id,
  label,
  icon,
  tool,
  ravenPath,
  emptyKey,
}: {
  id: ViewerPlace;
  label: Key;
  icon: string;
  tool: string;
  ravenPath: string;
  emptyKey: Key;
}): ViewDef {
  function useRows(limit?: number) {
    const viewer = useViewer();
    const { host, nav } = viewer;
    return useLoad<ViewerListPage>(
      async () => {
        const page = await callData<ViewerListPage>(host, tool, {
          ...(limit ? { limit } : {}),
          ...(nav.query ? { query: nav.query } : {}),
        });
        viewer.learn(page);
        return page;
      },
      `${id}:${limit ?? 0}:${nav.query}`,
    );
  }

  const Inline: ComponentType = () => {
    const viewer = useViewer();
    const { t, locale, timeZone } = viewer;
    const load = useRows(4);
    const rows: CardRow[] = (load.data?.rows ?? []).map((row) => ({
      key: row.id,
      primary: row.title,
      secondary: row.detail,
      meta: formatWhen(row.at, locale, timeZone),
      ravenPath,
      accountId: row.emailAccountId,
      onOpen: () => viewer.openFull({ place: id, itemId: row.id }),
    }));
    return (
      <InlineCard
        title={t(label)}
        loading={load.loading}
        error={load.error}
        onRetry={load.reload}
        empty={t(emptyKey)}
        rows={rows}
        openAll={() => viewer.openFull({ place: id, itemId: null })}
        ravenPath={ravenPath}
        ravenAccountId={load.data?.rows[0]?.emailAccountId ?? null}
      />
    );
  };

  const Full: ComponentType = () => {
    const viewer = useViewer();
    const { t, locale, timeZone, nav } = viewer;
    const load = useRows();
    if (load.loading && !load.data) return <Skeleton rows={6} />;
    if (load.error || !load.data)
      return (
        <Notice
          tone="danger"
          action={<Button onClick={load.reload}>{t("retry")}</Button>}
        >
          {t("loadError")}
        </Notice>
      );
    const rows = load.data.rows;
    const open = rows.find((row) => row.id === nav.itemId);
    if (open)
      return (
        <Detail
          row={open}
          place={id}
          back={() => viewer.go({ itemId: null })}
          raven={(row) =>
            viewer.openLink(
              viewer.ravenUrl(row.emailAccountId, row.link ?? ravenPath),
            )
          }
        />
      );
    return (
      <div>
        <h2 className="list-title">{t(label)}</h2>
        {load.data.message ? <Notice>{load.data.message}</Notice> : null}
        {!rows.length ? <p className="muted">{t(emptyKey)}</p> : null}
        <ul className="list">
          {rows.map((row) => (
            <li key={row.id}>
              <button
                type="button"
                className="row"
                onClick={() => viewer.go({ itemId: row.id })}
              >
                <span className="row-main">
                  <span className="row-primary">{row.title}</span>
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
  };

  return { id, label, icon, Inline, Full };
}

function Detail({
  row,
  place,
  back,
  raven,
}: {
  row: ViewerRow;
  place: ViewerPlace;
  back: () => void;
  raven: (row: ViewerRow) => void;
}) {
  const viewer = useViewer();
  const { t, locale, timeZone } = viewer;

  useEffect(() => {
    // The id only: what it says reaches the model through the tools that mark it as other people's.
    viewer.tellModel(
      `The person has an item of ${place} open in the Raven Elite viewer (id ${row.id}).`,
    );
  }, [place, row.id, viewer]);

  return (
    <div className="detail">
      <Button kind="quiet" onClick={back}>
        {t("back")}
      </Button>
      <h2 className="detail-title">{row.title}</h2>
      <p className="muted">{formatWhen(row.at, locale, timeZone)}</p>
      <p className="mail-text">{row.detail}</p>
      <Button kind="primary" onClick={() => raven(row)}>
        {t("openInRaven")}
      </Button>
    </div>
  );
}

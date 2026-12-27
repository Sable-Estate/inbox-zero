import { callData } from "./api";
import { formatWhen } from "./format";
import { useLoad, useViewer } from "./state";
import { Button, Notice, Skeleton } from "./ui";

type Hit = {
  kind: "email" | "chat" | "file" | "event";
  id: string;
  title: string;
  snippet: string;
  date: string | null;
  threadId: string | null;
  account: string;
  open: {
    kind: string;
    emailAccountId: string;
    threadId?: string;
    conversationId?: string;
    permalink?: string | null;
    url?: string | null;
  };
};

/** One search over mail, chats, files and events, for places without a list of their own. */
export function SearchResults({ query }: { query: string }) {
  const viewer = useViewer();
  const { host, t, locale, timeZone } = viewer;
  const load = useLoad<{ items: Hit[] }>(
    () => callData(host, "search_everything", { text: query, limit: 8 }),
    `search:${query}`,
  );
  if (load.loading && !load.data) return <Skeleton rows={5} />;
  if (load.error)
    return (
      <Notice
        tone="danger"
        action={<Button onClick={load.reload}>{t("retry")}</Button>}
      >
        {t("loadError")}
      </Notice>
    );
  const items = load.data?.items ?? [];
  if (!items.length) return <p className="muted">{t("nothingFound")}</p>;

  const open = (hit: Hit) => {
    if (hit.kind === "email" && hit.threadId)
      return viewer.go({
        place: "emails",
        query: "",
        itemId: hit.threadId,
        accountId: hit.open.emailAccountId,
      });
    if (hit.kind === "chat" && hit.open.conversationId)
      return viewer.go({
        place: "messages",
        query: "",
        itemId: hit.open.conversationId,
        accountId: hit.open.emailAccountId,
      });
    const url = hit.open.permalink ?? hit.open.url;
    if (url) return viewer.openLink(url);
    viewer.openLink(
      viewer.ravenUrl(
        hit.open.emailAccountId,
        hit.kind === "chat" ? "/mail/chats" : "/today",
      ),
    );
  };

  return (
    <ul className="list">
      {items.map((hit) => (
        <li key={`${hit.kind}:${hit.id}`}>
          <button type="button" className="row" onClick={() => open(hit)}>
            <span className="row-main">
              <span className="row-primary">{hit.title}</span>
              <span className="row-secondary">{t(`kind_${hit.kind}`)}</span>
              <span className="row-preview">{hit.snippet}</span>
            </span>
            <span className="row-meta">
              {formatWhen(hit.date, locale, timeZone)}
            </span>
          </button>
        </li>
      ))}
    </ul>
  );
}

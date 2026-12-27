import { webAddress } from "../../links";
import { useEffect } from "react";
import { useViewer, useLoad } from "../../state";
import { callData } from "../../api";
import type { ViewerTodayPage, ViewerTodayRow } from "../../contract";
import { InlineCard, type CardRow } from "../../card";
import { formatWhen } from "../../format";
import { Button, Notice, Section, Skeleton } from "../../ui";
import type { ViewDef } from "../registry";

export const today: ViewDef = {
  id: "today",
  label: "today",
  icon: "today",
  Inline: TodayInline,
  Full: TodayFull,
};

function useToday(limit?: number) {
  const { host, learn } = useViewer();
  return useLoad<ViewerTodayPage>(
    async () => {
      const page = await callData<ViewerTodayPage>(
        host,
        "viewer_today",
        limit ? { limit } : {},
      );
      learn(page);
      return page;
    },
    `today:${limit ?? 0}`,
  );
}

function openRow(
  viewer: ReturnType<typeof useViewer>,
  row: ViewerTodayRow,
  inline: boolean,
) {
  if (row.kind === "chat" && row.link)
    return viewer.openLink(
      webAddress(row.link) ?? viewer.ravenUrl(row.emailAccountId, row.link),
    );
  const patch =
    row.threadId && row.kind !== "chat"
      ? {
          place: "emails" as const,
          itemId: row.threadId,
          accountId: row.emailAccountId,
          query: "",
        }
      : row.kind === "chat"
        ? { place: "messages" as const, itemId: row.key, query: "" }
        : { place: "today" as const, itemId: row.key, query: "" };
  if (inline) return viewer.openFull(patch);
  viewer.go(patch);
}

function ravenPathOf(row: ViewerTodayRow) {
  if (row.kind === "chat" && row.link) return row.link;
  return row.threadId ? `/mail?thread-id=${row.threadId}` : "/today";
}

function TodayInline() {
  const viewer = useViewer();
  const { t, locale, timeZone } = viewer;
  const load = useToday(4);
  const page = load.data;
  const all = page ? [...page.answer, ...page.meetings, ...page.waiting] : [];
  const rows: CardRow[] = all.map((row) => ({
    key: row.key,
    primary: row.title,
    secondary: row.subject,
    meta: formatWhen(row.at, locale, timeZone),
    ravenPath: ravenPathOf(row),
    accountId: row.emailAccountId,
    onOpen: () => openRow(viewer, row, true),
  }));
  return (
    <InlineCard
      title={t("today")}
      loading={load.loading}
      error={load.error}
      onRetry={load.reload}
      empty={t("nothingNeedsYou")}
      rows={rows}
      openAll={() => viewer.openFull({ place: "today", itemId: null })}
      ravenPath="/today"
      ravenAccountId={page?.answer[0]?.emailAccountId ?? null}
    />
  );
}

function TodayFull() {
  const viewer = useViewer();
  const { t, locale, timeZone, nav } = viewer;
  const load = useToday();
  const page = load.data;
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

  const meeting = page.meetings.find((row) => row.key === nav.itemId);
  if (meeting) return <MeetingDetail meeting={meeting} />;

  const list = (rows: ViewerTodayRow[], empty: string) =>
    rows.length ? (
      <ul className="list">
        {rows.map((row) => (
          <li key={row.key}>
            <button
              type="button"
              className="row"
              onClick={() => openRow(viewer, row, false)}
            >
              <span className="row-main">
                <span className="row-primary">{row.title}</span>
                <span className="row-secondary">{row.subject}</span>
                {row.preview ? (
                  <span className="row-preview">{row.preview}</span>
                ) : null}
                {row.lateDays ? (
                  <span className="row-late">
                    {t("noAnswerDays", { n: row.lateDays })}
                  </span>
                ) : null}
              </span>
              <span className="row-meta">
                {formatWhen(row.at, locale, timeZone)}
              </span>
            </button>
          </li>
        ))}
      </ul>
    ) : (
      <p className="muted">{empty}</p>
    );

  return (
    <div className="today">
      {page.failedAccounts.length ? (
        <Notice action={<Button onClick={load.reload}>{t("retry")}</Button>}>
          {t("couldntRead", { list: page.failedAccounts.join(", ") })}
        </Notice>
      ) : null}
      <Section title={t("needsAnswer")}>
        {list(page.answer, t("nothingWaitingAnswer"))}
        {page.answerMore ? <p className="muted">{t("moreThanFive")}</p> : null}
      </Section>
      <Section title={t("comingUp")}>
        {list(page.meetings, t("noMeetings"))}
      </Section>
      <Section title={t("waitingOnOthers")}>
        {list(page.waiting, t("notWaiting"))}
      </Section>
    </div>
  );
}

function MeetingDetail({ meeting }: { meeting: ViewerTodayRow }) {
  const viewer = useViewer();
  const { t, locale, timeZone } = viewer;

  useEffect(() => {
    viewer.tellModel(
      `The person has a meeting open in the Raven Elite viewer (id ${meeting.key}).`,
    );
  }, [meeting.key, viewer]);

  return (
    <div className="detail">
      <Button kind="quiet" onClick={() => viewer.go({ itemId: null })}>
        {t("back")}
      </Button>
      <h2 className="detail-title">{meeting.title}</h2>
      <p className="muted">{formatWhen(meeting.at, locale, timeZone)}</p>
      {meeting.link ? (
        <Button
          kind="primary"
          onClick={() => viewer.openLink(meeting.link ?? "")}
        >
          {t("openMeeting")}
        </Button>
      ) : null}
      <Button
        onClick={() =>
          viewer.openLink(viewer.ravenUrl(meeting.emailAccountId, "/today"))
        }
      >
        {t("openInRaven")}
      </Button>
    </div>
  );
}

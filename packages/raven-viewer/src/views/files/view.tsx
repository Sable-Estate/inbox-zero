import { useState } from "react";
import { callData } from "../../api";
import type { Host } from "../../host";
import { InlineCard, type CardRow } from "../../card";
import type { ViewerFileEntry, ViewerFilesPage } from "../../contract";
import { formatSize } from "../../format";
import { type Nav, useLoad, useViewer } from "../../state";
import { Button, Icon, Notice, Skeleton } from "../../ui";
import type { ViewDef } from "../registry";
import { FileDetail } from "./detail";

export const files: ViewDef = {
  id: "files",
  label: "files",
  icon: "files",
  Inline: FilesInline,
  Full: FilesFull,
};

type Place = {
  spaceId: string | null;
  folderId: string | null;
  accountId: string | null;
  name: string;
};

function FilesInline() {
  const viewer = useViewer();
  const { host, t, nav } = viewer;
  const load = useLoad<ViewerFilesPage>(async () => {
    const page = await callData<ViewerFilesPage>(host, "viewer_files", {
      limit: 4,
      ...filesArgs(nav),
    });
    viewer.learn(page);
    return page;
  }, `files-inline:${nav.query}:${nav.itemId}:${nav.spaceId}:${nav.folderId}`);
  const rows: CardRow[] = (load.data?.entries ?? []).map((entry) => ({
    key: `${entry.spaceId}:${entry.id}`,
    primary: entry.name,
    secondary: entry.sourceLabel,
    meta: entry.kind === "file" ? formatSize(entry.size) : "",
    ravenPath: "/storage/raven-drive",
    accountId: entry.emailAccountId,
    onOpen: () =>
      viewer.openFull({
        place: "files",
        itemId: entry.kind === "file" ? entry.id : null,
        accountId: entry.emailAccountId,
        spaceId: entry.spaceId,
        folderId: entry.kind === "folder" ? entry.id : nav.folderId,
      }),
  }));
  return (
    <InlineCard
      title={t("files")}
      loading={load.loading}
      error={load.error}
      onRetry={load.reload}
      empty={t("noFiles")}
      rows={rows}
      openAll={() =>
        viewer.openFull({
          place: "files",
          itemId: nav.itemId,
          accountId: nav.accountId,
          spaceId: nav.spaceId,
          folderId: nav.folderId,
        })
      }
      ravenPath="/storage/raven-drive"
      ravenAccountId={load.data?.entries[0]?.emailAccountId ?? null}
    />
  );
}

/** What the file list is asked for: the open file, the folder in its space, or search words. */
function filesArgs(nav: Nav) {
  return {
    ...(nav.itemId ? { itemId: nav.itemId } : {}),
    ...(nav.accountId ? { emailAccountId: nav.accountId } : {}),
    ...(nav.spaceId ? { spaceId: nav.spaceId } : {}),
    ...(nav.folderId ? { folderId: nav.folderId } : {}),
    ...(nav.query ? { query: nav.query } : {}),
  };
}

function FilesFull() {
  const viewer = useViewer();
  const { host, t, nav } = viewer;
  const [trail, setTrail] = useState<Place[]>(
    nav.spaceId || nav.folderId
      ? [
          {
            spaceId: nav.spaceId,
            folderId: nav.folderId,
            accountId: nav.accountId,
            name: "",
          },
        ]
      : [],
  );
  const [opened, setOpened] = useState<ViewerFileEntry | null>(null);
  const [removed, setRemoved] = useState<Set<string>>(new Set());
  const [moving, setMoving] = useState<Set<string>>(new Set());
  const [moveFailed, setMoveFailed] = useState(false);
  const [renamed, setRenamed] = useState<Record<string, string>>({});
  const here = trail.at(-1);

  const load = useLoad<ViewerFilesPage>(async () => {
    const page = await callData<ViewerFilesPage>(host, "viewer_files", {
      ...(here?.spaceId ? { spaceId: here.spaceId } : {}),
      ...(here?.folderId ? { folderId: here.folderId } : {}),
      ...(here?.accountId ? { emailAccountId: here.accountId } : {}),
      ...(nav.query ? { query: nav.query } : {}),
    });
    viewer.learn(page);
    return page;
  }, `files:${here?.spaceId}:${here?.folderId}:${nav.query}`);

  // A file named by the request (from open_raven) is looked up; one the
  // person tapped is already known.
  const wanted = nav.itemId && opened?.id !== nav.itemId ? nav.itemId : null;
  const target = useLoad<ViewerFilesPage>(
    () =>
      callData<ViewerFilesPage>(host, "viewer_files", {
        itemId: wanted,
        ...(nav.accountId ? { emailAccountId: nav.accountId } : {}),
        ...(nav.spaceId ? { spaceId: nav.spaceId } : {}),
      }),
    `file:${wanted}`,
    Boolean(wanted),
  );
  const open =
    opened && opened.id === nav.itemId
      ? opened
      : wanted
        ? (target.data?.entries[0] ?? null)
        : null;
  const setOpen = (entry: ViewerFileEntry | null) => {
    setOpened(entry);
    viewer.go({ itemId: entry ? entry.id : null });
  };

  const key = (entry: ViewerFileEntry) => `${entry.spaceId}:${entry.id}`;
  const entries = (load.data?.entries ?? [])
    .filter((entry) => !removed.has(key(entry)))
    .map((entry) =>
      renamed[key(entry)] ? { ...entry, name: renamed[key(entry)] } : entry,
    );

  const rename = async (entry: ViewerFileEntry, newName: string) => {
    const base = {
      emailAccountId: entry.emailAccountId,
      spaceId: entry.spaceId ?? undefined,
      itemId: entry.id,
    };
    const old = entry.name;
    await callData(host, "rename_drive_item", { ...base, newName });
    setRenamed((current) => ({ ...current, [key(entry)]: newName }));
    setOpen({ ...entry, name: newName });
    viewer.undo.offer({
      label: t("renamed"),
      revert: async () => {
        await callData(host, "rename_drive_item", { ...base, newName: old });
        setRenamed((current) => ({ ...current, [key(entry)]: old }));
      },
    });
  };

  const remove = async (entry: ViewerFileEntry) => {
    const base = {
      emailAccountId: entry.emailAccountId,
      spaceId: entry.spaceId ?? undefined,
      itemId: entry.id,
    };
    setOpen(null);
    setMoveFailed(false);
    setMoving((current) => new Set(current).add(key(entry)));
    try {
      await finishMove(host, "delete_drive_item", base);
    } catch {
      setMoving((current) => without(current, key(entry)));
      setMoveFailed(true);
      return;
    }
    setMoving((current) => without(current, key(entry)));
    setRemoved((current) => new Set(current).add(key(entry)));
    viewer.undo.offer({
      label: t("deleted"),
      revert: async () => {
        await finishMove(host, "restore_drive_item", base);
        setRemoved((current) => without(current, key(entry)));
      },
    });
  };

  if (wanted && target.loading) return <Skeleton rows={4} />;
  if (open)
    return (
      <FileDetail
        entry={open}
        onBack={() => setOpen(null)}
        onRename={(name) => rename(open, name)}
        onDelete={() => remove(open)}
      />
    );

  const go = (entry: ViewerFileEntry) => {
    if (entry.kind === "file") return setOpen(entry);
    setTrail((current) => [
      ...current,
      {
        spaceId: entry.kind === "space" ? entry.id : entry.spaceId,
        folderId: entry.kind === "space" ? null : entry.id,
        accountId: entry.emailAccountId,
        name: entry.name,
      },
    ]);
  };

  return (
    <div className="files">
      <div className="list-bar">
        {trail.length ? (
          <Button
            kind="quiet"
            onClick={() => setTrail((current) => current.slice(0, -1))}
          >
            <Icon name="back" />
            <span className="btn-text">{t("back")}</span>
          </Button>
        ) : null}
        <h2 className="list-title">
          {here?.name ||
            (nav.query ? `${t("search")}: ${nav.query}` : t("files"))}
        </h2>
      </div>
      {load.data?.message ? <Notice>{load.data.message}</Notice> : null}
      {moveFailed ? <Notice tone="danger">{t("moveFailed")}</Notice> : null}
      {load.loading && !load.data ? <Skeleton rows={6} /> : null}
      {load.error ? (
        <Notice
          tone="danger"
          action={<Button onClick={load.reload}>{t("retry")}</Button>}
        >
          {t("loadError")}
        </Notice>
      ) : null}
      {!load.loading && !load.error && !entries.length ? (
        <p className="muted">{t("noFiles")}</p>
      ) : null}
      <ul className="list">
        {entries.map((entry) => (
          <li key={key(entry)}>
            <button
              type="button"
              className="row"
              disabled={moving.has(key(entry))}
              onClick={() => go(entry)}
            >
              <Icon name={entry.kind === "file" ? "file" : "folder"} />
              <span className="row-main">
                <span className="row-primary">{entry.name}</span>
                <span className="row-secondary">{entry.sourceLabel}</span>
              </span>
              <span className="row-meta">
                {moving.has(key(entry))
                  ? t("moving")
                  : entry.kind === "file"
                    ? formatSize(entry.size)
                    : ""}
              </span>
            </button>
          </li>
        ))}
      </ul>
      {load.data?.nextMarker ? (
        <p className="muted">{t("moreInRaven")}</p>
      ) : null}
    </div>
  );
}

function without(set: Set<string>, key: string) {
  const next = new Set(set);
  next.delete(key);
  return next;
}

type MoveAnswer = { completed?: boolean; item?: { taskId?: string } };

// The drive may work for up to half a minute before it answers that a move is still going.
const MOVE_CALL = { timeoutMs: 90_000 };
const MOVE_CHECK_MS = 1500;
const MOVE_CHECKS = 40;

/**
 * Runs a delete or restore until the drive says it is finished. `completed:
 * false` with a task is a move still going: it is asked about again with that
 * task. `completed: false` without one means it did not finish.
 */
async function finishMove(
  host: Host,
  tool: "delete_drive_item" | "restore_drive_item",
  base: Record<string, unknown>,
) {
  let answer = await callData<MoveAnswer>(host, tool, base, MOVE_CALL);
  for (let check = 0; !answer.completed; check += 1) {
    const taskId = answer.item?.taskId;
    if (!taskId || check >= MOVE_CHECKS)
      throw new Error("The move did not finish");
    await new Promise((resolve) => setTimeout(resolve, MOVE_CHECK_MS));
    answer = await callData<MoveAnswer>(
      host,
      tool,
      { ...base, taskId },
      MOVE_CALL,
    );
  }
}

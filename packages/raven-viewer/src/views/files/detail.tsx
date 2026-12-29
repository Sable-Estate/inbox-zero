import { useEffect, useState } from "react";
import { callData } from "../../api";
import type {
  ViewerFileChunk,
  ViewerFileEntry,
  ViewerShare,
} from "../../contract";
import { formatDay, formatSize, formatWhen } from "../../format";
import { useViewer } from "../../state";
import { Button, Notice, Skeleton } from "../../ui";
import {
  base64FromBytes,
  bytesFromBase64,
  canPreview,
  joinBytes,
  PREVIEW_LIMIT_BYTES,
  previewKind,
} from "./preview";

type Preview =
  | { state: "loading" }
  | { state: "image" | "pdf"; url: string }
  | { state: "text"; text: string }
  | { state: "error" };

const TEXT_SHOWN_CHARS = 200_000;

export function FileDetail({
  entry,
  onBack,
  onRename,
  onDelete,
}: {
  entry: ViewerFileEntry;
  onBack: () => void;
  onRename: (name: string) => Promise<void>;
  onDelete: () => Promise<void>;
}) {
  const viewer = useViewer();
  const { host, t, locale, timeZone, permissions } = viewer;
  const kind = previewKind(entry.mimeType, entry.name);
  const showable = canPreview(kind, entry.size, entry.source);
  const [preview, setPreview] = useState<Preview | null>(
    showable ? { state: "loading" } : null,
  );
  const [share, setShare] = useState<
    | { state: "none" }
    | { state: "working" }
    | { state: "ready"; link: ViewerShare; copied: boolean | null }
    | { state: "error" }
  >({ state: "none" });
  const [renaming, setRenaming] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState(false);

  useEffect(() => {
    viewer.tellModel(
      `The person has a file open in the Raven Elite viewer (file id ${entry.id}${
        entry.spaceId ? `, space id ${entry.spaceId}` : ""
      }, mailbox id ${entry.emailAccountId}). Use read_drive_file to read it when asked about "this file".`,
    );
  }, [entry.id, entry.spaceId, entry.emailAccountId, viewer]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: loads once per file
  useEffect(() => {
    if (!showable || !kind) return;
    let current = true;
    (async () => {
      const parts: Uint8Array[] = [];
      let offset = 0;
      let mimeType = entry.mimeType ?? "application/octet-stream";
      for (;;) {
        const chunk = await callData<ViewerFileChunk>(
          host,
          "viewer_file_chunk",
          {
            emailAccountId: entry.emailAccountId,
            spaceId: entry.spaceId ?? undefined,
            itemId: entry.id,
            offset,
          },
        );
        if (!current) return;
        mimeType = chunk.mimeType || mimeType;
        const bytes = bytesFromBase64(chunk.dataBase64);
        parts.push(bytes);
        offset += bytes.length;
        if (chunk.done || !bytes.length) break;
        if (offset > PREVIEW_LIMIT_BYTES) throw new Error("too large");
      }
      const all = joinBytes(parts);
      if (kind === "text")
        setPreview({
          state: "text",
          text: new TextDecoder().decode(all).slice(0, TEXT_SHOWN_CHARS),
        });
      else {
        const type = kind === "pdf" ? "application/pdf" : mimeType;
        setPreview({
          state: kind,
          url: `data:${type};base64,${base64FromBytes(all)}`,
        });
      }
    })().catch(() => {
      if (current) setPreview({ state: "error" });
    });
    return () => {
      current = false;
    };
  }, [entry.id, entry.spaceId]);

  const makeLink = async () => {
    setShare({ state: "working" });
    try {
      const link = await callData<ViewerShare>(host, "viewer_file_share", {
        emailAccountId: entry.emailAccountId,
        spaceId: entry.spaceId ?? undefined,
        itemId: entry.id,
      });
      setShare({ state: "ready", link, copied: null });
    } catch {
      setShare({ state: "error" });
    }
  };

  const copy = async (url: string) => {
    let copied = false;
    try {
      await navigator.clipboard.writeText(url);
      copied = true;
    } catch {
      const field = document.getElementById(
        "share-url",
      ) as HTMLInputElement | null;
      field?.select();
      try {
        copied = document.execCommand("copy");
      } catch {
        copied = false;
      }
    }
    setShare((current) =>
      current.state === "ready" ? { ...current, copied } : current,
    );
  };

  const ownFile = entry.source !== "linked";
  return (
    <div className="detail">
      <div className="reader-bar">
        <Button kind="quiet" onClick={onBack}>
          {t("back")}
        </Button>
      </div>
      <h2 className="detail-title">{entry.name}</h2>
      <p className="muted">
        {[
          entry.sourceLabel,
          formatSize(entry.size),
          entry.updatedAt ? formatWhen(entry.updatedAt, locale, timeZone) : "",
        ]
          .filter(Boolean)
          .join(" · ")}
      </p>

      {preview?.state === "loading" ? <Skeleton rows={4} /> : null}
      {preview?.state === "image" ? (
        // biome-ignore lint/performance/noImgElement: the picture is embedded data of the file, not a page asset
        // biome-ignore lint/correctness/useImageSize: the size is not known before it loads
        <img className="preview-image" src={preview.url} alt={entry.name} />
      ) : null}
      {preview?.state === "pdf" ? (
        <object
          className="preview-pdf"
          type="application/pdf"
          data={preview.url}
          aria-label={entry.name}
        >
          <p className="muted">{t("noPreview")}</p>
        </object>
      ) : null}
      {preview?.state === "text" ? (
        <pre className="preview-text">{preview.text}</pre>
      ) : null}
      {preview?.state === "error" ? (
        <Notice tone="danger">{t("loadError")}</Notice>
      ) : null}
      {!showable ? (
        <p className="muted">
          {ownFile && entry.size !== null && entry.size > PREVIEW_LIMIT_BYTES
            ? t("tooLarge")
            : t("noPreview")}
        </p>
      ) : null}

      <div className="detail-actions">
        {entry.link ? (
          <Button onClick={() => viewer.openLink(entry.link ?? "")}>
            {t("openByLink")}
          </Button>
        ) : null}
        {entry.editUrl ? (
          <Button onClick={() => viewer.openLink(entry.editUrl ?? "")}>
            {t("edit")}
          </Button>
        ) : null}
        {ownFile && entry.canShare && permissions.write ? (
          <Button
            onClick={() => makeLink()}
            disabled={share.state === "working"}
          >
            {t("shareLink")}
          </Button>
        ) : null}
        {ownFile && permissions.write ? (
          <>
            <Button onClick={() => setRenaming(entry.name)}>
              {t("rename")}
            </Button>
            <Button
              disabled={busy}
              onClick={() => {
                setBusy(true);
                setProblem(false);
                onDelete()
                  .catch(() => setProblem(true))
                  .finally(() => setBusy(false));
              }}
            >
              {t("delete")}
            </Button>
          </>
        ) : null}
      </div>

      {share.state === "ready" ? (
        <div className="share">
          <label className="field">
            <span>{t("shareLink")}</span>
            <input id="share-url" readOnly value={share.link.url} />
          </label>
          <p className="muted">
            {t("validUntil", { date: formatDay(share.link.expiresAt, locale) })}
          </p>
          <Button onClick={() => copy(share.link.url)}>
            {share.copied ? t("copied") : t("copy")}
          </Button>
          {share.copied === false ? (
            <span className="muted">{t("copyFailed")}</span>
          ) : null}
        </div>
      ) : null}
      {problem ? <Notice tone="danger">{t("loadError")}</Notice> : null}
      {share.state === "error" ? (
        <Notice tone="danger">{t("loadError")}</Notice>
      ) : null}

      {renaming !== null ? (
        <form
          className="rename"
          onSubmit={(event) => {
            event.preventDefault();
            const name = renaming.trim();
            if (!name || name === entry.name) return setRenaming(null);
            setBusy(true);
            setProblem(false);
            onRename(name)
              .then(() => setRenaming(null))
              .catch(() => setProblem(true))
              .finally(() => setBusy(false));
          }}
        >
          <label className="field">
            <span>{t("rename")}</span>
            <input
              value={renaming}
              onChange={(event) => setRenaming(event.target.value)}
            />
          </label>
          <Button type="submit" kind="primary" disabled={busy}>
            {t("save")}
          </Button>
          <Button onClick={() => setRenaming(null)}>{t("cancel")}</Button>
        </form>
      ) : null}
    </div>
  );
}

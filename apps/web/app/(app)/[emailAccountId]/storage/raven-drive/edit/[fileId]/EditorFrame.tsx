"use client";

import { useEffect, useRef, useState } from "react";
import Link from "next/link";
import { Trans } from "@lingui/react/macro";
import { ArrowLeftIcon, ShareIcon } from "lucide-react";
import { Button } from "@/components/ui/button";
import { statusFromEditorMessage, type EditorStatus } from "./editor-status";

const FRAME_NAME = "raven-document-editor";

// Scripts and the editor's own storage, its form post, the print and PDF
// windows, dialogs and downloads: nothing else (no top-level navigation).
const FRAME_SANDBOX = [
  "allow-scripts",
  "allow-same-origin",
  "allow-forms",
  "allow-popups",
  "allow-popups-to-escape-sandbox",
  "allow-modals",
  "allow-downloads",
].join(" ");

export function EditorFrame({
  fileName,
  actionUrl,
  accessToken,
  accessTokenExpiresAt,
  editorOrigin,
  backHref,
  shareHref,
  canWrite,
}: {
  fileName: string;
  actionUrl: string;
  accessToken: string;
  accessTokenExpiresAt: number;
  editorOrigin: string;
  backHref: string;
  shareHref: string;
  canWrite: boolean;
}) {
  const form = useRef<HTMLFormElement>(null);
  const frame = useRef<HTMLIFrameElement>(null);
  const [status, setStatus] = useState<EditorStatus>("saved");

  useEffect(() => {
    form.current?.submit();
  }, []);

  useEffect(() => {
    function onMessage(event: MessageEvent) {
      if (event.source !== frame.current?.contentWindow) return;
      const next = statusFromEditorMessage({
        data: event.data,
        origin: event.origin,
        editorOrigin,
      });
      if (next) setStatus(next);
      if (isFrameReady(event.data))
        frame.current?.contentWindow?.postMessage(
          JSON.stringify({ MessageId: "Host_PostmessageReady" }),
          editorOrigin,
        );
    }
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, [editorOrigin]);

  return (
    <div className="flex h-[calc(100svh-5rem)] max-[820px]:h-[calc(100svh-12rem)] flex-col">
      <div className="flex items-center justify-between gap-2 border-b px-3 py-2">
        <div className="flex min-w-0 items-center gap-2">
          <Button variant="ghost" size="sm" asChild className="min-h-[44px]">
            <Link href={backHref}>
              <ArrowLeftIcon className="size-4" />
              <Trans>Back</Trans>
            </Link>
          </Button>
          <h1 className="truncate text-base font-semibold">{fileName}</h1>
        </div>
        <div className="flex items-center gap-2">
          <span className="text-sm text-muted-foreground" aria-live="polite">
            {canWrite ? (
              status === "saving" ? (
                <Trans>Saving…</Trans>
              ) : (
                <Trans>Saved</Trans>
              )
            ) : (
              <Trans>Open only</Trans>
            )}
          </span>
          <Button variant="outline" size="sm" asChild className="min-h-[44px]">
            <Link href={shareHref}>
              <ShareIcon className="size-4" />
              <Trans>Share</Trans>
            </Link>
          </Button>
        </div>
      </div>
      <form ref={form} action={actionUrl} method="post" target={FRAME_NAME}>
        <input type="hidden" name="access_token" value={accessToken} />
        <input
          type="hidden"
          name="access_token_ttl"
          value={String(accessTokenExpiresAt)}
        />
      </form>
      <iframe
        ref={frame}
        name={FRAME_NAME}
        title={fileName}
        className="w-full flex-1 border-0"
        sandbox={FRAME_SANDBOX}
        allow="clipboard-read; clipboard-write"
      />
    </div>
  );
}

function isFrameReady(data: unknown) {
  try {
    const message = typeof data === "string" ? JSON.parse(data) : data;
    return (
      message?.MessageId === "App_LoadingStatus" &&
      message?.Values?.Status === "Frame_Ready"
    );
  } catch {
    return false;
  }
}

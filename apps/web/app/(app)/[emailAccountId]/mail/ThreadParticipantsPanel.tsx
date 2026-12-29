"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import { Trans, useLingui } from "@lingui/react/macro";
import { SearchIcon, XIcon } from "lucide-react";
import {
  getThreadParticipantRoles,
  type ThreadParticipantRole,
} from "@/app/(app)/[emailAccountId]/mail/thread-participant-roles";
import { AttachmentPreviewProvider } from "@/components/email-list/AttachmentPreview";
import { EmailAttachments } from "@/components/email-list/EmailAttachments";
import type { ThreadMessage } from "@/components/email-list/types";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetTitle,
} from "@/components/ui/sheet";
import { useAccount } from "@/providers/EmailAccountProvider";
import { useComposeModal } from "@/providers/ComposeModalProvider";
import { prefixPath } from "@/utils/path";
import { GmailLabel } from "@/utils/gmail/label";
import { extractNameFromEmail } from "@/utils/email";

type ThreadParticipantsPanelProps = {
  messages: ThreadMessage[];
  /** Older messages exist that are not loaded, and may add people. */
  hasMore: boolean;
  /** Messages whose body, and so their files, are not loaded yet. */
  missingBodyIds?: Set<string>;
  /**
   * `inline` sits beside the reader as a pane. `sheet` slides over it, for
   * viewports too narrow to give up a column.
   */
  variant: "inline" | "sheet";
  onClose: () => void;
};

/** Everyone on a thread, its files, and a way to write to some of them. */
export function ThreadParticipantsPanel({
  messages,
  hasMore,
  missingBodyIds,
  variant,
  onClose,
}: ThreadParticipantsPanelProps) {
  const { t } = useLingui();
  const { emailAccountId, userEmail } = useAccount();
  const { openComposeTo } = useComposeModal();
  const [search, setSearch] = useState("");
  const [selected, setSelected] = useState<string[]>([]);
  const meLabel = t`me`;
  const shownMessages = useMemo(
    () =>
      messages.filter(
        (message) => !message.labelIds?.includes(GmailLabel.DRAFT),
      ),
    [messages],
  );
  const participants = useMemo(
    () => getThreadParticipantRoles(shownMessages, userEmail, meLabel),
    [shownMessages, userEmail, meLabel],
  );
  const personIds = usePersonIds(
    participants.filter((p) => p.address && !p.isMe).map((p) => p.address),
  );
  const messagesWithFiles = shownMessages.filter(
    (message) => message.attachments?.length,
  );
  const filesMayBeIncomplete = shownMessages.some((message) =>
    missingBodyIds?.has(message.id),
  );
  const needle = search.trim().toLowerCase();
  const matching = participants.filter(
    (participant) =>
      !needle ||
      participant.address.includes(needle) ||
      participant.names.some((name) => name.toLowerCase().includes(needle)),
  );

  const inlineRef = useCallback((element: HTMLElement | null) => {
    element?.focus();
  }, []);

  const roleLabels: Record<ThreadParticipantRole, string> = {
    wrote: t`Wrote`,
    to: t`To`,
    cc: t`Cc only`,
  };

  const body = (
    // Any link in the panel leaves the thread behind, so it closes with it.
    <div
      className="min-h-0 flex-1 space-y-6 overflow-y-auto px-5 py-5"
      onClickCapture={(event) => {
        if (event.target instanceof Element && event.target.closest("a"))
          onClose();
      }}
    >
      <section>
        <h3 className="font-medium text-foreground text-xs uppercase tracking-wide">
          <Trans>People</Trans>
        </h3>
        {hasMore ? (
          <p className="mt-2 text-muted-foreground text-xs">
            <Trans>
              Older messages are not loaded yet and may add more people.
            </Trans>
          </p>
        ) : null}
        <ul className="mt-3 space-y-3">
          {participants.map((participant) => (
            <li key={participant.address || participant.names.join()}>
              <div className="flex items-start justify-between gap-2">
                <div className="min-w-0">
                  <div className="truncate font-medium text-foreground text-sm">
                    {participant.names.join(", ")}
                  </div>
                  {participant.address ? (
                    <div className="truncate text-muted-foreground text-xs">
                      {participant.address}
                    </div>
                  ) : null}
                </div>
                <Badge className="shrink-0 font-normal" variant="outline">
                  {roleLabels[participant.role]}
                </Badge>
              </div>
              {participant.address ? (
                <PersonLinks
                  address={participant.address}
                  emailAccountId={emailAccountId}
                  personId={personIds[participant.address]}
                />
              ) : null}
            </li>
          ))}
        </ul>
      </section>

      <section className="border-border border-t pt-5">
        <h3 className="font-medium text-foreground text-xs uppercase tracking-wide">
          <Trans>Files</Trans>
        </h3>
        {filesMayBeIncomplete ? (
          <p className="mt-2 text-muted-foreground text-xs">
            <Trans>
              Some messages are still loading, so this list may be incomplete.
            </Trans>
          </p>
        ) : null}
        {messagesWithFiles.length ? (
          <AttachmentPreviewProvider>
            {messagesWithFiles.map((message) => (
              <div key={message.id}>
                <div className="mt-3 truncate text-muted-foreground text-xs">
                  {extractNameFromEmail(message.headers.from)}
                </div>
                <EmailAttachments message={message} />
              </div>
            ))}
          </AttachmentPreviewProvider>
        ) : (
          <p className="mt-2 text-muted-foreground text-sm">
            <Trans>No files on this thread.</Trans>
          </p>
        )}
      </section>

      <section className="border-border border-t pt-5">
        <h3 className="font-medium text-foreground text-xs uppercase tracking-wide">
          <Trans>Write to people on this thread</Trans>
        </h3>
        <div className="relative mt-3">
          <SearchIcon className="-translate-y-1/2 absolute top-1/2 left-2.5 size-3.5 text-muted-foreground" />
          <Input
            aria-label={t`Search people on this thread`}
            className="pl-8"
            onChange={(event) => setSearch(event.target.value)}
            placeholder={t`Search people`}
            value={search}
          />
        </div>
        <ul className="mt-3 space-y-1">
          {matching.map((participant) => {
            const canSelect = Boolean(participant.address) && !participant.isMe;
            const label = participant.names.join(", ");
            return (
              <li
                className="flex items-center gap-3 rounded-md px-1 py-1.5"
                key={participant.address || participant.names.join()}
              >
                <Checkbox
                  aria-label={t`Select ${label}`}
                  checked={selected.includes(participant.address)}
                  disabled={!canSelect}
                  onCheckedChange={(checked) =>
                    setSelected((current) =>
                      checked
                        ? [...current, participant.address]
                        : current.filter(
                            (address) => address !== participant.address,
                          ),
                    )
                  }
                />
                <div className="min-w-0">
                  <div className="truncate text-foreground text-sm">
                    {label}
                  </div>
                  {participant.address ? (
                    <div className="truncate text-muted-foreground text-xs">
                      {participant.address}
                    </div>
                  ) : null}
                </div>
              </li>
            );
          })}
        </ul>
        <Button
          className="mt-3"
          disabled={selected.length === 0}
          onClick={() => {
            // The sheet is modal and would stay over the new message.
            onClose();
            openComposeTo(selected, emailAccountId);
          }}
          size="sm"
          type="button"
        >
          <Trans>Write to them</Trans>
        </Button>
      </section>
    </div>
  );

  if (variant === "sheet") {
    return (
      <Sheet onOpenChange={(open) => !open && onClose()} open>
        <SheetContent className="flex w-full flex-col gap-0 overflow-hidden p-0 sm:max-w-md">
          <SheetTitle className="border-border border-b px-5 py-4 pr-12 font-title font-medium text-base">
            <Trans>Everyone on this thread</Trans>
          </SheetTitle>
          <SheetDescription className="sr-only">
            <Trans>People, files and a way to write to them</Trans>
          </SheetDescription>
          {body}
        </SheetContent>
      </Sheet>
    );
  }

  return (
    <aside
      aria-label={t`Everyone on this thread`}
      className="flex w-80 shrink-0 flex-col border-border border-l bg-card outline-none"
      data-testid="thread-participants-panel"
      onKeyDown={(event) => {
        if (event.key !== "Escape") return;
        // Stopped here so the mail shell's Escape shortcut, which listens on
        // the document, doesn't also close the whole reader.
        event.preventDefault();
        event.stopPropagation();
        onClose();
      }}
      ref={inlineRef}
      tabIndex={-1}
    >
      <div className="flex items-start gap-2 border-border border-b px-5 py-4">
        <h2 className="min-w-0 flex-1 font-title font-medium text-base text-foreground">
          <Trans>Everyone on this thread</Trans>
        </h2>
        <Button
          aria-label={t`Close people panel`}
          className="-mr-2 -mt-1"
          onClick={onClose}
          size="iconXs"
          type="button"
          variant="ghostMuted"
        >
          <XIcon className="size-4" />
        </Button>
      </div>
      {body}
    </aside>
  );
}

function PersonLinks({
  address,
  emailAccountId,
  personId,
}: {
  address: string;
  emailAccountId: string;
  personId: string | null | undefined;
}) {
  const linkClass =
    "text-muted-foreground text-xs underline-offset-2 hover:text-foreground hover:underline";
  const contactPath = personId
    ? prefixPath(emailAccountId, `/contacts/${encodeURIComponent(personId)}`)
    : undefined;
  return (
    <div className="mt-1 flex flex-wrap gap-x-3 gap-y-1">
      <Link
        className={linkClass}
        href={prefixPath(
          emailAccountId,
          `/mail?q=${encodeURIComponent(address)}`,
        )}
      >
        <Trans>Other threads</Trans>
      </Link>
      {contactPath ? (
        <>
          <Link className={linkClass} href={contactPath}>
            <Trans>Open person</Trans>
          </Link>
          <Link className={linkClass} href={`${contactPath}?tab=open`}>
            <Trans>Open items</Trans>
          </Link>
        </>
      ) : null}
    </div>
  );
}

/**
 * One lookup per complete address, one after another, kept while the panel is
 * open. Any answer but a match, including a failed request, is no person.
 */
function usePersonIds(addresses: string[]) {
  const [ids, setIds] = useState<Record<string, string | null>>({});
  const looked = useRef(new Map<string, string | null>());
  const key = addresses.join("\n");

  useEffect(() => {
    const controller = new AbortController();
    const pending = key ? key.split("\n") : [];
    (async () => {
      for (const address of pending) {
        if (looked.current.has(address)) continue;
        const id = await findPersonId(address, controller.signal);
        if (controller.signal.aborted) return;
        looked.current.set(address, id);
        setIds((current) => ({ ...current, [address]: id }));
      }
    })();
    return () => controller.abort();
  }, [key]);

  return ids;
}

async function findPersonId(address: string, signal: AbortSignal) {
  try {
    const response = await fetch(
      `/api/user/people?q=${encodeURIComponent(address)}`,
      { signal },
    );
    if (!response.ok) return null;
    const answer = (await response.json()) as {
      status?: string;
      data?: { rows?: { id: string }[] };
    };
    return answer.status === "ok" ? (answer.data?.rows?.[0]?.id ?? null) : null;
  } catch {
    return null;
  }
}

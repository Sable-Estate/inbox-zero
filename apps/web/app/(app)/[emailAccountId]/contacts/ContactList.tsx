"use client";

import { useEffect, useRef, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { Trans, useLingui } from "@lingui/react/macro";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { useAccount } from "@/providers/EmailAccountProvider";
import type { PersonRow } from "@/utils/people/list";
import { prefixPath } from "@/utils/path";
import { cn } from "@/utils";
import { formatWhen } from "../storage/file-list";
import { usePaged } from "./use-paged";

const SEARCH_WAIT_MS = 250;

export function ContactList({
  selectedId,
  isPhone,
}: {
  selectedId: string | null;
  isPhone: boolean;
}) {
  const { t } = useLingui();
  const router = useRouter();
  const { emailAccountId } = useAccount();
  const [typed, setTyped] = useState("");
  const [text, setText] = useState("");
  const [automatic, setAutomatic] = useState(false);
  const [position, setPosition] = useState({ at: 0, start: "" });
  const rowRefs = useRef<(HTMLAnchorElement | null)[]>([]);
  const end = useRef<HTMLDivElement | null>(null);

  // Typing waits; the text stands in the address when it is a whole one.
  useEffect(() => {
    const timer = setTimeout(() => setText(typed.trim()), SEARCH_WAIT_MS);
    return () => clearTimeout(timer);
  }, [typed]);

  const params = new URLSearchParams();
  if (text) params.set("q", text);
  if (automatic) params.set("automatic", "1");
  const query = params.toString();
  const list = usePaged<PersonRow>(
    `/api/user/people${query ? `?${query}` : ""}`,
  );
  const { rows, hasMore, loadMore, loadingMore, status } = list;
  // The position belongs to the list it was made in: another search or another
  // first row starts at the top again.
  const start = `${query}|${rows[0]?.id ?? ""}`;
  const focused = position.start === start ? position.at : 0;
  const setFocused = (at: number) => setPosition({ at, start });

  // More rows while scrolling. A short page leaves the end in view, so it asks
  // again at once.
  // biome-ignore lint/correctness/useExhaustiveDependencies: observing again asks again while the end stays in view
  useEffect(() => {
    const node = end.current;
    if (!node || !hasMore || typeof IntersectionObserver === "undefined")
      return;
    const observer = new IntersectionObserver((entries) => {
      if (entries.some((entry) => entry.isIntersecting)) loadMore();
    });
    observer.observe(node);
    return () => observer.disconnect();
  }, [hasMore, loadMore, rows.length]);

  const hrefOf = (id: string) => prefixPath(emailAccountId, `/contacts/${id}`);
  const move = (index: number) => {
    const next = Math.max(0, Math.min(index, rows.length - 1));
    setFocused(next);
    rowRefs.current[next]?.focus();
  };
  // Arrows, Enter and Esc work in the list, never while a person is typing.
  const onKeyDown = (event: React.KeyboardEvent) => {
    const target = event.target as HTMLElement;
    if (target.closest("button, input, textarea, select, [contenteditable]"))
      return;
    if (event.key === "ArrowDown") {
      event.preventDefault();
      move(focused + 1);
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      move(focused - 1);
    } else if (event.key === "Enter") {
      const row = rows[focused];
      if (row) {
        event.preventDefault();
        router.push(hrefOf(row.id));
      }
    } else if (event.key === "Escape" && selectedId) {
      router.push(prefixPath(emailAccountId, "/contacts"));
    }
  };

  const searching = text !== "" || automatic;
  return (
    <div className="flex min-h-0 w-full flex-col border-border min-[821px]:w-[clamp(258px,32vw,400px)] min-[821px]:shrink-0 min-[821px]:border-r">
      <div className="px-4 py-3">
        <h1 className="text-xl font-semibold">
          <Trans>Contacts</Trans>
        </h1>
      </div>
      <div className="flex flex-col gap-2 px-3 pb-2">
        <Input
          type="search"
          value={typed}
          onChange={(event) => setTyped(event.target.value)}
          placeholder={t`Search by name or address`}
          aria-label={t`Search people`}
          className={cn(isPhone && "min-h-[44px]")}
        />
        <div>
          <button
            type="button"
            aria-pressed={automatic}
            onClick={() => setAutomatic((on) => !on)}
            className={cn(
              "rounded-full border border-border px-3 py-1 text-xs text-muted-foreground hover:bg-accent",
              automatic && "bg-accent font-medium text-foreground",
              isPhone && "min-h-[44px]",
            )}
          >
            <Trans>Automatic senders</Trans>
          </button>
        </div>
      </div>

      <div
        className="min-h-0 flex-1 overflow-y-auto"
        onKeyDown={onKeyDown}
        role="presentation"
      >
        {status === "unreachable" && (
          <div
            role="status"
            className="flex items-center gap-2 border-y border-border bg-muted/40 px-4 py-2 text-sm"
          >
            <span className="min-w-0 flex-1">
              <Trans>Contacts can&apos;t be reached right now</Trans>
            </span>
            <Button
              variant="outline"
              size="sm"
              onClick={list.retry}
              className={cn(isPhone && "min-h-[44px]")}
            >
              <Trans>Try again</Trans>
            </Button>
          </div>
        )}
        {status === "unavailable" && (
          <p className="px-4 py-6 text-sm text-muted-foreground">
            <Trans>This page isn&apos;t available</Trans>
          </p>
        )}
        {status === "loading" && (
          <p className="px-4 py-6 text-sm text-muted-foreground">
            <Trans>Loading…</Trans>
          </p>
        )}
        {status === "ok" && rows.length === 0 && !hasMore && (
          <p className="px-4 py-6 text-sm text-muted-foreground">
            {searching ? (
              <Trans>Nothing found</Trans>
            ) : (
              <Trans>People appear here once your mail has been read</Trans>
            )}
          </p>
        )}
        {rows.map((row, index) => {
          const name = row.name ?? row.address ?? t`Unknown`;
          const second = [
            row.name ? row.address : null,
            row.lastDate ? formatWhen(row.lastDate) : t`In your address book`,
          ].filter(Boolean);
          return (
            <Link
              key={row.id}
              ref={(node: HTMLAnchorElement | null) => {
                rowRefs.current[index] = node;
              }}
              href={hrefOf(row.id)}
              onFocus={() => setFocused(index)}
              aria-current={selectedId === row.id ? "true" : undefined}
              className={cn(
                "block border-b border-border px-3 py-2.5 hover:bg-accent focus:bg-accent focus:outline-none",
                selectedId === row.id && "bg-accent",
                isPhone && "min-h-[44px]",
              )}
            >
              <span className="block truncate text-sm font-medium">{name}</span>
              <span className="mt-0.5 block truncate text-xs text-muted-foreground">
                {second.join(" · ")}
              </span>
            </Link>
          );
        })}
        {hasMore && (
          <div ref={end} className="px-3 py-3">
            <Button
              variant="outline"
              size="sm"
              loading={loadingMore}
              onClick={loadMore}
              className={cn(isPhone && "min-h-[44px]")}
            >
              <Trans>Show more</Trans>
            </Button>
          </div>
        )}
      </div>
    </div>
  );
}

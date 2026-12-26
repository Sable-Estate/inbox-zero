"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import useSWRInfinite from "swr/infinite";
import type { PeopleOutcome } from "@/utils/people/access";

type Page<Row> = PeopleOutcome<{ rows: Row[]; nextCursor: string | null }>;

// Pages of one request, newest first, each asked with the cursor of the one
// before. A cursor lasts only a short while: when the engine no longer knows
// it, the list starts again from the top.
export function usePaged<Row>(base: string | null) {
  const { data, error, size, setSize, mutate, isLoading, isValidating } =
    useSWRInfinite<Page<Row>>(
      (index, previous) => {
        if (!base) return null;
        if (index === 0) return base;
        if (previous?.status !== "ok" || !previous.data.nextCursor) return null;
        return `${base}${base.includes("?") ? "&" : "?"}cursor=${encodeURIComponent(previous.data.nextCursor)}`;
      },
      // Seen again later, a list is read again: a mailbox unlinked meanwhile must
      // not keep showing its rows.
      {
        revalidateFirstPage: false,
        revalidateOnMount: true,
        revalidateOnFocus: false,
      },
    );
  const pages = data ?? [];
  const restart = pages.some((page) => page.status === "restart");
  const [restarting, setRestarting] = useState(false);
  const busy = useRef(false);
  useEffect(() => {
    if (!restart || busy.current) return;
    busy.current = true;
    setRestarting(true);
    setSize(1);
    mutate().finally(() => {
      busy.current = false;
      setRestarting(false);
    });
  }, [restart, setSize, mutate]);

  const last = pages.at(-1);
  const hasMore =
    !restart &&
    !restarting &&
    last?.status === "ok" &&
    Boolean(last.data.nextCursor);
  // Nothing more is asked while the list starts again: its cursors are old.
  const loadMore = useCallback(() => {
    if (!busy.current) setSize((n) => n + 1);
  }, [setSize]);

  let status: "loading" | "ok" | "unavailable" | "unreachable" = "ok";
  if (pages.some((page) => page.status === "unavailable"))
    status = "unavailable";
  else if (error || pages.some((page) => page.status === "unreachable"))
    status = "unreachable";
  else if (isLoading || restart || restarting || !data) status = "loading";

  return {
    rows: pages.flatMap((page) => (page.status === "ok" ? page.data.rows : [])),
    status,
    hasMore,
    loadingMore: isValidating && size > pages.length,
    loadMore,
    retry: () => mutate(),
    size,
  };
}

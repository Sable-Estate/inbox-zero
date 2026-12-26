"use client";

import { useCallback, useEffect } from "react";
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
      { revalidateFirstPage: false, revalidateOnFocus: false },
    );
  const pages = data ?? [];
  const restart = pages.some((page) => page.status === "restart");
  useEffect(() => {
    if (!restart) return;
    setSize(1);
    mutate();
  }, [restart, setSize, mutate]);

  const last = pages.at(-1);
  const hasMore = last?.status === "ok" && Boolean(last.data.nextCursor);
  const loadMore = useCallback(() => setSize((n) => n + 1), [setSize]);

  let status: "loading" | "ok" | "unavailable" | "unreachable" = "ok";
  if (pages.some((page) => page.status === "unavailable"))
    status = "unavailable";
  else if (error || pages.some((page) => page.status === "unreachable"))
    status = "unreachable";
  else if (isLoading || restart || !data) status = "loading";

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

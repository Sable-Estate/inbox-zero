"use client";

import { useEffect, useState } from "react";
import type { GetWorkflowLastRunsResponse } from "@/app/api/user/workflows/last-runs/route";

const BATCH = 5;

type Known = Record<
  string,
  {
    mine: boolean | null;
    last: Extract<
      GetWorkflowLastRunsResponse,
      { ok: true }
    >["value"][number]["last"];
  }
>;

// Five at a time, after the list is on the screen, so it never waits.
export function useLastRuns(ids: string[]) {
  const [known, setKnown] = useState<Known>({});
  const key = ids.join(",");

  useEffect(() => {
    let cancelled = false;
    const wanted = key ? key.split(",") : [];
    (async () => {
      for (let i = 0; i < wanted.length; i += BATCH) {
        if (cancelled) return;
        const batch = wanted.slice(i, i + BATCH);
        try {
          const response = await fetch(
            `/api/user/workflows/last-runs?ids=${batch.map(encodeURIComponent).join(",")}`,
          );
          const body = (await response.json()) as GetWorkflowLastRunsResponse;
          if (cancelled || !body.ok) continue;
          setKnown((current) => ({
            ...current,
            ...Object.fromEntries(
              body.value.map((v) => [v.id, { mine: v.mine, last: v.last }]),
            ),
          }));
        } catch {
          // The rows stay without a last run.
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [key]);

  return known;
}

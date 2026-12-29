import type { SearchStreamLine } from "@/app/api/search/route";
import type {
  SearchItem,
  SearchItemMerge,
  SearchSourceStatus,
  SearchTotals,
} from "@/utils/search/search-everything";

export type SearchStreamPhase = "running" | "done" | "broken";

export type SearchStreamState = {
  phase: SearchStreamPhase;
  items: SearchItem[];
  sources: SearchSourceStatus[];
  totals: SearchTotals;
  /** Set when the request failed before any line arrived (e.g. 401). */
  httpStatus?: number;
};

const EMPTY_TOTALS: SearchTotals = {
  totalItems: 0,
  sourcesTotal: 0,
  sourcesDone: 0,
  sourcesOk: 0,
  hasMore: false,
};

export function initialSearchStreamState(): SearchStreamState {
  return { phase: "running", items: [], sources: [], totals: EMPTY_TOTALS };
}

export function brokenSearchStreamState(
  state: SearchStreamState,
  httpStatus?: number,
): SearchStreamState {
  return { ...state, phase: "broken", httpStatus };
}

function itemKey(kind: SearchItem["kind"], id: string): string {
  return `${kind}:${id}`;
}

function upsertSource(
  sources: SearchSourceStatus[],
  status: SearchSourceStatus,
): SearchSourceStatus[] {
  const index = sources.findIndex((source) => source.id === status.id);
  if (index === -1) return [...sources, status];
  const next = [...sources];
  next[index] = status;
  return next;
}

function applyMerge(items: SearchItem[], merge: SearchItemMerge): SearchItem[] {
  // Find the row by its own kind, not open.kind: an attachment is a file row
  // whose open is the parent mail.
  return items.map((item) =>
    item.id === merge.id &&
    (merge.kind === undefined || item.kind === merge.kind)
      ? {
          ...item,
          accounts: merge.accounts,
          open: merge.open,
          why: merge.why ?? item.why,
          conversation: merge.conversation ?? item.conversation,
          snippet: item.snippet || merge.snippet || "",
        }
      : item,
  );
}

function totalsFor(
  items: SearchItem[],
  sources: SearchSourceStatus[],
  counts: { sourcesDone: number; sourcesTotal: number },
): SearchTotals {
  return {
    totalItems: items.length,
    sourcesDone: counts.sourcesDone,
    sourcesTotal: counts.sourcesTotal,
    sourcesOk: sources.filter((source) => source.state === "ok").length,
    hasMore: sources.some((source) => source.hasMore),
  };
}

/**
 * Rows keep their arrival order: new items are appended, merges update the row
 * in place, and the final line corrects counts without reordering anything.
 */
export function applySearchStreamLine(
  state: SearchStreamState,
  line: SearchStreamLine,
): SearchStreamState {
  if (line.type === "source") {
    const known = new Set(
      state.items.map((item) => itemKey(item.kind, item.id)),
    );
    const added = line.items.filter(
      (item) => !known.has(itemKey(item.kind, item.id)),
    );
    let items = added.length > 0 ? [...state.items, ...added] : state.items;
    for (const merge of line.merged) items = applyMerge(items, merge);
    const sources = upsertSource(state.sources, line.source);
    return {
      ...state,
      items,
      sources,
      totals: totalsFor(items, sources, line.totals),
    };
  }

  if (line.type === "done") {
    if (line.error) return { ...state, phase: "broken" };
    const finalByKey = new Map(
      line.items.map((item) => [itemKey(item.kind, item.id), item]),
    );
    let items = state.items.map((item) => {
      const final = finalByKey.get(itemKey(item.kind, item.id));
      return final
        ? {
            ...item,
            accounts: final.accounts,
            open: final.open,
            why: final.why ?? item.why,
            conversation: final.conversation ?? item.conversation,
            snippet: item.snippet || final.snippet,
          }
        : item;
    });
    const known = new Set(items.map((item) => itemKey(item.kind, item.id)));
    const missing = line.items.filter(
      (item) => !known.has(itemKey(item.kind, item.id)),
    );
    if (missing.length > 0) items = [...items, ...missing];
    let sources = state.sources;
    for (const status of line.sources) sources = upsertSource(sources, status);
    return { ...state, phase: "done", items, sources, totals: line.totals };
  }

  return state;
}

/**
 * Splits NDJSON chunks into whole lines. TextDecoder in streaming mode holds
 * back a multi-byte character cut between chunks, and the buffer holds a line
 * cut between chunks, so neither is ever parsed half.
 */
export function createNdjsonDecoder() {
  const decoder = new TextDecoder("utf-8");
  let buffer = "";
  return {
    push(chunk: Uint8Array): string[] {
      buffer += decoder.decode(chunk, { stream: true });
      const lines = buffer.split("\n");
      buffer = lines.pop() ?? "";
      return lines.filter((line) => line.trim().length > 0);
    },
    flush(): string[] {
      buffer += decoder.decode();
      const rest = buffer.trim();
      buffer = "";
      return rest.length > 0 ? [rest] : [];
    },
  };
}

function applyLines(
  state: SearchStreamState,
  lines: string[],
): SearchStreamState {
  let next = state;
  for (const raw of lines) {
    let line: SearchStreamLine;
    try {
      line = JSON.parse(raw) as SearchStreamLine;
    } catch {
      continue;
    }
    if (!line || typeof line.type !== "string") continue;
    next = applySearchStreamLine(next, line);
  }
  return next;
}

export type SearchStreamRunner = {
  start(url: string, onState: (state: SearchStreamState) => void): void;
  stop(): void;
};

/**
 * One runner per screen: starting a search aborts the previous request, and a
 * generation counter keeps lines of an aborted run from touching the new state.
 */
export function createSearchStreamRunner(
  fetchImpl: typeof fetch = fetch,
): SearchStreamRunner {
  let controller: AbortController | null = null;
  let generation = 0;

  const stop = () => {
    generation += 1;
    controller?.abort();
    controller = null;
  };

  const start = (url: string, onState: (state: SearchStreamState) => void) => {
    stop();
    const run = generation;
    const current = new AbortController();
    controller = current;
    let state = initialSearchStreamState();
    onState(state);

    const consume = async () => {
      try {
        const response = await fetchImpl(url, {
          signal: current.signal,
          headers: { Accept: "application/x-ndjson" },
        });
        if (run !== generation) return;
        if (!response.ok) {
          onState(brokenSearchStreamState(state, response.status));
          return;
        }
        if (!response.body) {
          onState(brokenSearchStreamState(state));
          return;
        }
        const reader = response.body.getReader();
        const decoder = createNdjsonDecoder();
        for (;;) {
          const { done, value } = await reader.read();
          if (run !== generation) return;
          if (done) break;
          if (value) state = applyLines(state, decoder.push(value));
          onState(state);
        }
        state = applyLines(state, decoder.flush());
        if (state.phase !== "done") state = brokenSearchStreamState(state);
        onState(state);
      } catch {
        if (run !== generation || current.signal.aborted) return;
        onState(brokenSearchStreamState(state));
      }
    };
    consume();
  };

  return { start, stop };
}

export const SEARCH_GROUP_KINDS = ["email", "chat", "file", "event"] as const;
export type SearchGroupKind = (typeof SEARCH_GROUP_KINDS)[number];

export function groupSearchItems(
  items: SearchItem[],
): { kind: SearchGroupKind; items: SearchItem[] }[] {
  return SEARCH_GROUP_KINDS.map((kind) => ({
    kind,
    items: items.filter((item) => item.kind === kind),
  }));
}

export function sortSearchItemsNewestFirst(items: SearchItem[]): SearchItem[] {
  const time = (item: SearchItem) => {
    if (!item.date) return Number.NEGATIVE_INFINITY;
    const parsed = Date.parse(item.date);
    return Number.isNaN(parsed) ? Number.NEGATIVE_INFINITY : parsed;
  };
  return [...items].sort((a, b) => time(b) - time(a));
}

export type SearchSourceNotice =
  | { kind: "slow" }
  | { kind: "link_expired" }
  | { kind: "busy"; retryAfterSeconds?: number; retryAt?: string }
  | { kind: "error" };

/** ok and switched_off sources are never named on the page. */
export function searchSourceNotice(
  source: SearchSourceStatus,
): SearchSourceNotice | null {
  switch (source.state) {
    case "slow":
      return { kind: "slow" };
    case "link_expired":
      return { kind: "link_expired" };
    case "busy":
      return {
        kind: "busy",
        retryAfterSeconds: source.retryAfterSeconds,
        retryAt: source.retryAt,
      };
    case "error":
      return { kind: "error" };
    default:
      return null;
  }
}

import type { ParsedSearchQuery } from "@/utils/search/search-words";

export type SearchKindFilter = "all" | "email" | "chat" | "file" | "event";

export type SearchPageState = {
  q: string;
  kind: SearchKindFilter;
  accountIds: string[];
  thread?: string;
};

const KIND_FILTERS: readonly SearchKindFilter[] = [
  "all",
  "email",
  "chat",
  "file",
  "event",
];

const KIND_SOURCES = {
  email: "mail",
  chat: "chats",
  file: "files",
  event: "events",
} as const;

/** Text, words, kinds and mailboxes live in the address, so a link repeats the search. */
export function readSearchPageState(params: URLSearchParams): SearchPageState {
  const kind = params.get("kind") as SearchKindFilter | null;
  return {
    q: params.get("q") ?? "",
    kind: kind && KIND_FILTERS.includes(kind) ? kind : "all",
    accountIds: (params.get("accounts") ?? "")
      .split(",")
      .map((id) => id.trim())
      .filter(Boolean),
    thread: params.get("thread") ?? undefined,
  };
}

export function writeSearchPageState(state: SearchPageState): URLSearchParams {
  const params = new URLSearchParams();
  if (state.q.trim()) params.set("q", state.q);
  if (state.kind !== "all") params.set("kind", state.kind);
  if (state.accountIds.length > 0) {
    params.set("accounts", state.accountIds.join(","));
  }
  if (state.thread) params.set("thread", state.thread);
  return params;
}

export type SearchApiQuery = {
  text?: string;
  person?: string;
  from?: string;
  to?: string;
  sources?: string[];
  emailAccountIds?: string[];
  thread?: string;
};

export function buildSearchApiQuery(
  parsed: ParsedSearchQuery,
  kind: SearchKindFilter,
  accountIds?: string[],
): SearchApiQuery {
  const query: SearchApiQuery = {};
  if (parsed.text) query.text = parsed.text;
  const person = parsed.words.filter((word) => word.key === "from").at(-1);
  if (person) query.person = person.value;
  const after = parsed.words.filter((word) => word.key === "after").at(-1);
  if (after) query.from = after.value;
  const before = parsed.words.filter((word) => word.key === "before").at(-1);
  if (before) query.to = before.value;
  if (kind !== "all") query.sources = [KIND_SOURCES[kind]];
  if (accountIds && accountIds.length > 0) query.emailAccountIds = accountIds;
  return query;
}

export function buildSearchApiUrl(query: SearchApiQuery): string {
  const params = new URLSearchParams();
  if (query.thread) {
    params.set("thread", query.thread);
    return `/api/search?${params.toString()}`;
  }
  if (query.text) params.set("text", query.text);
  if (query.person) params.set("person", query.person);
  if (query.from) params.set("from", query.from);
  if (query.to) params.set("to", query.to);
  for (const source of query.sources ?? []) params.append("sources", source);
  for (const id of query.emailAccountIds ?? []) {
    params.append("emailAccountId", id);
  }
  return `/api/search?${params.toString()}`;
}

export type SearchMailbox = {
  id: string;
  email: string;
  name: string | null;
};

/** in:<mailbox name or address> resolves against the connected mailboxes. */
export function resolveInWordAccountIds(
  parsed: ParsedSearchQuery,
  mailboxes: SearchMailbox[],
): { ids: string[]; unmatched: string[] } {
  const values = parsed.words
    .filter((word) => word.key === "in")
    .map((word) => word.value.toLowerCase());
  if (values.length === 0) return { ids: [], unmatched: [] };
  const ids = new Set<string>();
  const unmatched: string[] = [];
  for (const value of values) {
    const matches = mailboxes.filter(
      (mailbox) =>
        mailbox.email.toLowerCase().includes(value) ||
        (mailbox.name ?? "").toLowerCase().includes(value),
    );
    if (matches.length === 0) unmatched.push(value);
    for (const match of matches) ids.add(match.id);
  }
  return { ids: [...ids], unmatched };
}

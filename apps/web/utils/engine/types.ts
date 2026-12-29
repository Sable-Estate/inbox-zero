// The sources whose mailbox is read into the mail index.
export type MailEngineSource = "gmail" | "microsoft_mail" | "imap_mail";

export type EngineSource =
  | "gmail"
  | "microsoft_mail"
  | "imap_mail"
  | "slack"
  | "teams"
  | "raven_drive"
  | "google_drive"
  | "onedrive"
  | "dropbox"
  | "box"
  | "calendar"
  | "attachment";

export type EngineItemKind = "email" | "message" | "file" | "event";

// Metadata only; the engine refuses any snippet or body.
export type EngineItem = {
  item_id: string;
  kind: EngineItemKind;
  version: number;
  op: "upsert" | "delete";
  title?: string;
  people?: {
    address?: string;
    handle?: string;
    name?: string;
    role?: string;
  }[];
  dates?: Partial<
    Record<
      "created_at" | "updated_at" | "sent_at" | "start_at" | "end_at",
      string
    >
  >;
  container?: { thread?: string; channel?: string; folder?: string };
  links?: {
    message_id?: string;
    in_reply_to?: string;
    references?: string[];
    provider_thread_id?: string;
  };
  size?: number;
  mime?: string;
  labels?: string[];
  // Mail only: a mailing-list or bulk header was seen. Never the headers.
  bulk?: boolean;
  url?: string;
  last_verified_at?: string;
};

export type EngineIdentity = {
  personId: string;
  orgId: string;
  connectionId?: string;
};

export type IngestRequest = {
  person_id: string;
  org_id: string;
  connection_id: string;
  source: EngineSource;
  epoch: string;
  batch_id: string;
  items: EngineItem[];
  // Replaces the list of this connection; `[]` clears it; absent leaves it.
  own_addresses?: string[];
};

export type IngestResponse = {
  batch_id: string;
  applied: number;
  repeated: boolean;
  indexed_through: string;
};

export type ReconcileRequest = {
  connection_id: string;
  epoch: string;
  reconcile_id: string;
  page: number;
  final: boolean;
  items: { item_id: string; version: number }[];
};

export type ReconcileResponse = {
  missing: string[];
  stale: string[];
  extra: string[];
  complete: boolean;
};

export type SearchRequest = {
  query?: string;
  filters?: {
    kinds?: EngineItemKind[];
    // Each entry is one person: an address/handle or a nonempty array of
    // alternatives for them. Separate entries are ANDed.
    people?: (string | string[])[];
    tags?: string[];
    item_tags?: string[];
    subject?: string;
    dates?: { from?: string; to?: string };
    source?: EngineSource[];
    thread?: string;
    project?: string;
  };
  cursor?: string;
  limit?: number;
};

export type SearchResponse = {
  groups: { source: EngineSource; kind: EngineItemKind; count: number }[];
  items: (EngineItem & {
    connection_id: string;
    source: EngineSource;
    matched: string[];
  })[];
  next_cursor: string | null;
  indexed_through: Record<string, string | null>;
  live_sources?: string[];
};

// What a search gives back: `groups` is null when the counts cannot be trusted
// yet (a removal is still waiting), and the results stand alone. `connections`
// names the mailbox row each connection opens in, so a row opens like a live one.
export type SearchResult = Omit<SearchResponse, "groups"> & {
  groups: SearchResponse["groups"] | null;
  connections: { id: string; source: EngineSource; sourceRowId: string }[];
};

export type FeedHealthResponse = {
  connections: { connection_id: string; missing: number }[];
  failed_deletions: {
    connection_id: string | null;
    status: "waiting" | "running" | "dead";
    attempts: number;
  }[];
  oldest_waiting: string | null;
};

export type TagKind = "project" | "legal" | "company" | "topic";

export type EngineTag = {
  id: string;
  name: string;
  kind: TagKind;
};

export type TagUse = {
  id?: string;
  name: string;
  kind: TagKind;
  suggested?: boolean;
  derived?: boolean;
};

export type TagItemRef = { connection_id: string; item_id: string };
export type TagThreadRef = { connection_id: string; thread: string };

export type TagTargets = { items?: TagItemRef[]; threads?: TagThreadRef[] };

export type TagReadResponse = {
  items: (TagItemRef & { tags: TagUse[] })[];
  threads: (TagThreadRef & { tags: TagUse[] })[];
  missing?: { items: TagItemRef[]; threads: TagThreadRef[] };
};

export type TagItemsResponse = {
  tagged?: number;
  removed?: number;
  missing?: { items: TagItemRef[]; threads: TagThreadRef[] };
};

export type ProjectKind = "project" | "legal";

export type EngineSubject = {
  id: string;
  org_id: string;
  owner_id: string | null;
  name: string;
  type: ProjectKind;
  archived: boolean;
  needs_owner: boolean;
};

export type EngineSharedItem = {
  id: string;
  person_id: string;
  org_id: string;
  subject_id: string;
  shared_by: string;
  connection_id: string;
  item_id: string;
  source: EngineSource;
  shared_at: string;
  live_only: boolean;
  container_ids: string[];
  item: EngineItem | Record<string, never>;
  sharer_left: boolean;
};

export type EngineSubjectDetail = EngineSubject & {
  members: {
    subject_id: string;
    person_id: string;
    role: string;
    org_id: string;
  }[];
  copies: EngineSharedItem[];
  live_refs: EngineSharedItem[];
  count: number;
};

export type AddressBookKind = "saved" | "other";

export type AddressBookEntry = {
  entry_id: string;
  name?: string;
  addresses: string[];
  linkedin?: string;
};

export type AddressBookPageRequest = {
  connection_id: string;
  epoch: string;
  book: string;
  kind: AddressBookKind;
  mode: "full" | "changes";
  run_id: string;
  after?: string;
  page: number;
  final: boolean;
  entries: AddressBookEntry[];
  removed: string[];
};

export type AddressBookPageResponse = {
  run_id: string;
  page: number;
  complete: boolean;
  entry_count: number;
};

export type AddressBookListing = {
  books: {
    connection_id: string;
    book: string;
    kind: AddressBookKind;
    last_run: string | null;
    needs_full: boolean;
    entry_count: number;
  }[];
};

export type ContactLinkRequest = {
  links: {
    connection_id: string;
    item_id: string;
    address: string;
    linkedin: string;
  }[];
};

export type ContactLinkResponse = { saved: number; skipped: number };

export type LinkedinSource = "hand" | "address_book" | "signature";

export type EngineContact = {
  id: string;
  name: string | null;
  names: string[];
  addresses: string[];
  // Chat ids; never shown.
  handles: string[];
  item_count: number;
  newest_date: string | null;
  automatic: boolean;
  me: boolean;
  saved: boolean;
  written_to: boolean;
  linkedin: { url: string; from: LinkedinSource } | null;
  suggestions: ContactSuggestion[];
};

// "These two are the same person". `contacts` and `addresses` are not in the
// same order; an address may be a chat id, so the other person is read for
// what is shown.
export type ContactSuggestion = {
  kind: "same_person";
  contacts: string[];
  name: string | null;
  addresses: string[];
};

export type ContactsRequest = {
  words?: string;
  cursor?: string;
  limit?: number;
  address?: string;
  written_to?: true;
  linkedin?: "none";
};

export type ContactsResponse = {
  contacts: EngineContact[];
  next_cursor: string | null;
};

export type DecisionAction = "refuse" | "set";

export type LinkedinDecisionRequest = {
  kind: "linkedin";
  action: DecisionAction;
  // Left out when the engine gave no id: null is a 400.
  contact: string;
  url: string;
};

export type OpenItemDecisionRequest = {
  kind: "open_item";
  action: "done" | "keep" | "them_waiting";
  thread: string;
  contact?: string;
};

export type SamePersonDecisionRequest = {
  kind: "same_person";
  action: "accept" | "refuse";
  contacts: [string, string];
};

export type ProjectRefusalRequest = {
  kind: "project";
  action: "refuse";
  item: { connection_id: string; item_id: string };
  project_id: string;
};

export type ItemSuggestion = {
  item: { connection_id: string; item_id: string };
  name: string;
  reason: string;
  strength: number;
} & (
  | { kind: "tag"; tag_id: string; tag_kind: TagKind }
  | { kind: "project"; project_id: string; members_count: number }
);

export type ItemSuggestionsResponse = { suggestions: ItemSuggestion[] };

export type DecisionResponse = { decision: { id: string } };

export type TimelineRequest = {
  contact: string;
  cursor?: string;
  limit?: number;
};

export type TimelineDirection = "from" | "to" | "with";

// The same items a search gives, plus how the person stands to each.
export type TimelineItem = SearchResponse["items"][number] & {
  direction: TimelineDirection;
  // A colleague's copy in a project of the person's.
  shared?: boolean;
  // The address of theirs this item came from, when the engine names it.
  address?: string;
};

export type TimelineResponse = {
  items: TimelineItem[];
  next_cursor: string | null;
};

export type OpenItemsRequest = { contact: string };

export type EngineOpenItem = {
  kind: string;
  thread: string;
  waiting_on: "me" | "them";
  contact_id: string | null;
  item: { connection_id: string; item_id: string };
  date: string | null;
  quiet: boolean;
};

export type OpenItemsResponse = { items: EngineOpenItem[] };

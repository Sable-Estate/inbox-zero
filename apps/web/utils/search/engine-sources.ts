import type { StorageFile } from "@/generated/prisma/client";
import {
  FILE_SOURCES,
  fileConnectionKey,
} from "@/utils/engine/store-feeds/files";
import { toFileEntry } from "@/utils/search/file-entry";
import { storageFileToSearchFile } from "@/utils/storage-ledger/search";
import type {
  EngineItem,
  EngineItemKind,
  EngineSource,
} from "@/utils/engine/types";
import type {
  SearchItem,
  SearchItemWhy,
} from "@/utils/search/search-everything";

// One line per engine source that has a reader in this base. Only sources in
// the table are asked for; everything else stays live. A new source needs only
// its line here and its words on the screen.
export type EngineSearchRow = EngineItem & {
  connection_id: string;
  source: EngineSource;
  matched: string[];
  // The mailbox row the connection opens in (EmailAccount id for mail).
  source_row_id: string;
};

// The mailbox a calendar connection belongs to, by CalendarConnection id.
export type CalendarAccount = { emailAccountId: string; email: string };

export type EngineRowContext = {
  // Mailbox email address by EmailAccount id.
  accounts: Map<string, string>;
  // The person's own calendar connections, by CalendarConnection id.
  calendars?: Map<string, CalendarAccount>;
  // The person's own ledger rows of the drive files found, by `fileLedgerKey`.
  files?: Map<string, StorageFile>;
  person?: string;
  // A quoted phrase, asked as the title filter.
  phrase?: string;
  queryWords: string[];
  personWords: string[];
};

export type IndexEntry = {
  dedupeKey: string;
  item: SearchItem;
  timestampMs: number;
};

export type EngineSourceLine = {
  source: EngineSource;
  kinds: EngineItemKind[];
  group: "email" | "chat" | "file" | "event";
  toEntries: (rows: EngineSearchRow[], ctx: EngineRowContext) => IndexEntry[];
};

// The same folding the engine uses: lowercase, NFD, drop combining accents,
// map a few letters that NFD leaves alone, and share the Greek sigma form.
export function searchFold(value: string): string {
  return value
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/ß/g, "ss")
    .replace(/ø/g, "o")
    .replace(/ł/g, "l")
    .replace(/ς/g, "σ");
}

export function isFullAddress(value: string): boolean {
  return /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(value.trim());
}

export function personWordsOf(person?: string): string[] {
  if (!person) return [];
  return person.split(/\s+/).filter(Boolean).map(searchFold);
}

function timestampOf(row: EngineSearchRow): number {
  const date =
    row.dates?.sent_at ?? row.dates?.created_at ?? row.dates?.start_at;
  const ms = date ? Date.parse(date) : Number.NaN;
  return Number.isNaN(ms) ? Number.NEGATIVE_INFINITY : ms;
}

function dateOf(row: EngineSearchRow): string | null {
  return (
    row.dates?.sent_at ?? row.dates?.created_at ?? row.dates?.start_at ?? null
  );
}

// The conversation key, exactly as written (it keeps its < >): the first
// reference, else the message's own id, else the thread id.
export function conversationKey(row: EngineSearchRow): string | undefined {
  return (
    row.links?.references?.[0] ??
    row.links?.message_id ??
    row.container?.thread ??
    row.links?.provider_thread_id ??
    undefined
  );
}

function personName(row: EngineSearchRow, ctx: EngineRowContext): string {
  if (ctx.person && ctx.personWords.length === 0) {
    // A full address was asked for: name the entry that has that address.
    const asked = ctx.person.toLowerCase();
    const hit = (row.people ?? []).find(
      (person) => person.address?.toLowerCase() === asked,
    );
    return hit?.name || ctx.person;
  }
  const words = ctx.personWords.length ? ctx.personWords : ctx.queryWords;
  for (const person of row.people ?? []) {
    const fields = [person.name, person.address, person.handle].filter(
      (value): value is string => Boolean(value),
    );
    if (
      fields.some((field) => words.every((w) => searchFold(field).includes(w)))
    ) {
      return person.name || person.address || person.handle || ctx.person || "";
    }
  }
  if (!ctx.person) {
    // Words of the text matched as people, possibly in different entries.
    for (const person of row.people ?? []) {
      const text = searchFold(
        [person.name, person.address, person.handle].filter(Boolean).join(" "),
      );
      if (words.some((w) => text.includes(w))) {
        return person.name || person.address || person.handle || "";
      }
    }
  }
  return ctx.person || "";
}

function labelName(row: EngineSearchRow, ctx: EngineRowContext): string {
  for (const label of row.labels ?? []) {
    if (ctx.queryWords.some((w) => searchFold(label).includes(w))) return label;
  }
  return row.labels?.[0] ?? "";
}

export function whyForIndexRow(
  row: EngineSearchRow,
  ctx: EngineRowContext,
  kind: "email" | "file" | "event",
): SearchItemWhy | undefined {
  // Nothing was searched by words or person (dates only, a conversation).
  if (!ctx.person && !ctx.phrase && ctx.queryWords.length === 0) return;
  const matched = row.matched ?? [];
  const has = (suffix: string) => matched.some((m) => m.endsWith(suffix));
  const inTitle = has(":title") || matched.includes("filter:subject");
  if (kind === "file") {
    return inTitle ? { kind: "fileName" } : { kind: "inside" };
  }
  if (ctx.person) return { kind: "person", name: personName(row, ctx) };
  if (inTitle) return { kind: "title" };
  if (has(":label")) return { kind: "label", name: labelName(row, ctx) };
  if (has(":person")) {
    const name = personName(row, ctx);
    return name ? { kind: "person", name } : { kind: "inside" };
  }
  return { kind: "inside" };
}

// Live rows have no engine answer: compare title and people, folding case and
// accents, so the line still says where the match was.
export function whyForLiveRow(
  item: SearchItem,
  ctx: EngineRowContext,
): SearchItemWhy | undefined {
  const words = ctx.phrase
    ? [
        ...ctx.queryWords,
        ...ctx.phrase.split(/\s+/).filter(Boolean).map(searchFold),
      ]
    : ctx.queryWords;
  if (!ctx.person && words.length === 0) return;
  if (item.kind === "file") {
    return words.some((w) => searchFold(item.title).includes(w))
      ? { kind: "fileName" }
      : { kind: "inside" };
  }
  if (ctx.person) {
    const pw = ctx.personWords;
    const hit = item.people.find((p) =>
      pw.every((w) => searchFold(p).includes(w)),
    );
    if (hit) return { kind: "person", name: ctx.person };
  }
  if (words.some((w) => searchFold(item.title).includes(w))) {
    return { kind: "title" };
  }
  const person = item.people.find((p) =>
    words.some((w) => searchFold(p).includes(w)),
  );
  if (person) return { kind: "person", name: person };
  return { kind: "inside" };
}

function mailEntry(
  row: EngineSearchRow,
  email: string,
  ctx: EngineRowContext,
): IndexEntry {
  const messageId = row.item_id;
  const threadId = threadIdOf(row);
  const rfc822 = row.links?.message_id?.trim().replace(/^<|>$/g, "").trim();
  const dedupeKey = rfc822
    ? `email-msgid:${rfc822.toLowerCase()}`
    : `email:${row.source_row_id}:${messageId}`;
  const people = (row.people ?? [])
    .map((p) => p.name || p.address || p.handle)
    .filter((value): value is string => Boolean(value));
  const item: SearchItem = {
    kind: "email",
    id: messageId,
    account: email,
    accounts: [email],
    title: row.title ?? "",
    people,
    date: dateOf(row),
    snippet: "",
    threadId: threadId || null,
    open: {
      kind: "email",
      emailAccountId: row.source_row_id,
      messageId,
      threadId,
      locations: [
        {
          emailAccountId: row.source_row_id,
          account: email,
          messageId,
          threadId,
        },
      ],
    },
    why: whyForIndexRow(row, ctx, "email"),
    conversation: conversationKey(row),
  };
  return { dedupeKey, item, timestampMs: timestampOf(row) };
}

function threadIdOf(row: EngineSearchRow): string {
  return row.container?.thread ?? row.links?.provider_thread_id ?? "";
}

// An attachment (Gmail or Outlook) is a file row that opens its parent mail in the mailbox.
function attachmentEntry(
  row: EngineSearchRow,
  email: string,
  ctx: EngineRowContext,
): IndexEntry | null {
  const parentMessageId = row.item_id.split("/file/")[0];
  const threadId = threadIdOf(row);
  // Without a conversation the link would open nothing, so the row is left out.
  if (!threadId) return null;
  const item: SearchItem = {
    kind: "file",
    id: row.item_id,
    account: email,
    accounts: [email],
    title: row.title ?? "",
    people: [],
    date: dateOf(row),
    snippet: "",
    threadId: null,
    open: {
      kind: "email",
      emailAccountId: row.source_row_id,
      messageId: parentMessageId,
      threadId,
      locations: [
        {
          emailAccountId: row.source_row_id,
          account: email,
          messageId: parentMessageId,
          threadId,
        },
      ],
    },
    why: whyForIndexRow(row, ctx, "file"),
  };
  return {
    dedupeKey: `file:${row.item_id}`,
    item,
    timestampMs: timestampOf(row),
  };
}

export function fileLedgerKey(row: EngineSearchRow): string {
  return `${fileConnectionKey(row.source, row.source_row_id)}:${row.item_id}`;
}

// A drive file opens through the person's own ledger row (link and live key);
// no ledger row means the file is left out.
function driveFileEntries(
  rows: EngineSearchRow[],
  ctx: EngineRowContext,
): IndexEntry[] {
  return rows.flatMap((row) => {
    const file = ctx.files?.get(fileLedgerKey(row));
    if (!file || row.kind !== "file") return [];
    const entry = toFileEntry(storageFileToSearchFile(file));
    entry.item.why = whyForIndexRow(row, ctx, "file");
    return [entry];
  });
}

// An event opens its own provider link. Two accounts holding one meeting share
// the item id, so the key names the meeting alone and the row stands once.
function eventEntries(
  rows: EngineSearchRow[],
  ctx: EngineRowContext,
): IndexEntry[] {
  return rows.flatMap((row) => {
    const calendar = ctx.calendars?.get(row.source_row_id);
    if (!calendar || row.kind !== "event") return [];
    const start = row.dates?.start_at ?? null;
    const end = row.dates?.end_at ?? null;
    const item: SearchItem = {
      kind: "event",
      id: row.item_id,
      account: calendar.email,
      accounts: [calendar.email],
      title: row.title ?? "",
      people: (row.people ?? [])
        .map((p) => p.name || p.address || p.handle)
        .filter((value): value is string => Boolean(value)),
      date: start,
      snippet: "",
      threadId: null,
      open: {
        kind: "event",
        emailAccountId: calendar.emailAccountId,
        url: row.url ?? null,
      },
      event: {
        start,
        end,
        allDay: isAllDay(start, end),
        place: row.labels?.[0] ?? null,
      },
      why: whyForIndexRow(row, ctx, "event"),
    };
    return [
      {
        dedupeKey: `event:${row.item_id}`,
        item,
        timestampMs: timestampOf(row),
      },
    ];
  });
}

// The calendar reader writes an all-day event as whole UTC days, so both ends
// at midnight UTC a day or more apart is that shape and no zone may move it.
function isAllDay(start: string | null, end: string | null): boolean {
  const midnight = /T00:00:00\.000Z$/;
  if (!start || !end || !midnight.test(start) || !midnight.test(end))
    return false;
  return Date.parse(end) - Date.parse(start) >= 24 * 60 * 60 * 1000;
}

const MAIL_SOURCES = ["gmail", "microsoft_mail", "imap_mail"] as const;

export const ENGINE_SOURCE_LINES: EngineSourceLine[] = [
  ...MAIL_SOURCES.map(
    (source): EngineSourceLine => ({
      source,
      kinds: ["email", "file"],
      group: "email",
      toEntries: (rows, ctx) =>
        rows.flatMap((row) => {
          const email =
            ctx.accounts.get(row.source_row_id) ?? row.source_row_id;
          if (row.kind === "email") return [mailEntry(row, email, ctx)];
          if (row.kind === "file") {
            const entry = attachmentEntry(row, email, ctx);
            return entry ? [entry] : [];
          }
          return [];
        }),
    }),
  ),
  ...FILE_SOURCES.map(
    (source): EngineSourceLine => ({
      source,
      kinds: ["file"],
      group: "file",
      toEntries: driveFileEntries,
    }),
  ),
  {
    source: "calendar",
    kinds: ["event"],
    group: "event",
    toEntries: eventEntries,
  },
];

export function sourcesForKind(kind: EngineItemKind): EngineSource[] {
  return ENGINE_SOURCE_LINES.filter((line) => line.kinds.includes(kind)).map(
    (line) => line.source,
  );
}

export function lineForSource(
  source: EngineSource,
): EngineSourceLine | undefined {
  return ENGINE_SOURCE_LINES.find((line) => line.source === source);
}

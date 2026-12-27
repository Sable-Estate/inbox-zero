import { keepLiveItems } from "@/utils/engine/search";
import type { EngineClaimSubject } from "@/utils/engine/claim";
import { readTimeline, search } from "@/utils/engine/client";
import type { SearchResponse } from "@/utils/engine/types";
import {
  requestLimit,
  stepLimit,
  viaPeople,
  wasStopped,
} from "@/utils/people/access";
import { identitiesOf, readContact } from "@/utils/people/person";
import { originalRef, type OwnShares } from "@/utils/people/own-shares";
import { copyPlacesOf } from "@/utils/people/projects";
import {
  type ActivityRow,
  activityRows,
  type EngineRow,
} from "@/utils/people/rows";

const PAGE = 50;
const MAX_READS = 5;
const LOOKUP_LIMIT = 100;
const DAY_MS = 24 * 60 * 60 * 1000;

// omitted: shared items that could not be placed or shown on this page.
type Page = {
  rows: ActivityRow[];
  omitted: number;
  nextCursor: string | null;
};

// Everything with this person, newest first, as the engine orders it.
export async function readEverything(
  userId: string,
  emailAccountId: string,
  contactId: string,
  cursor?: string,
  signal: AbortSignal = requestLimit(),
): Promise<Page> {
  const { subject, contact } = await readContact(userId, contactId, signal);
  const answer = await viaPeople(() =>
    readTimeline(
      subject,
      { contact: contact.id, limit: PAGE, ...(cursor && { cursor }) },
      { signal },
    ),
  );
  const { rows, omitted } = await activityRows({
    userId,
    emailAccountId,
    personId: subject.personId,
    items: answer.items,
    // The page's time is shared by the timeline, the look-up and the places;
    // each of the last two gets at least a short while when none is left.
    copyPlaces: (keys) => copyPlacesOf(userId, keys, stepLimit(signal)),
    originalsOf: (copies, own) =>
      originalsOfCopies({
        userId,
        subject,
        identities: identitiesOf(contact),
        copies,
        own,
        signal: stepLimit(signal),
      }),
  });
  return { rows, omitted, nextCursor: answer.next_cursor };
}

// Emails with them, newest first; the page groups them by conversation.
export async function readEmails(
  userId: string,
  emailAccountId: string,
  contactId: string,
  cursor?: string,
  signal: AbortSignal = requestLimit(),
): Promise<Page> {
  return readKind({
    userId,
    emailAccountId,
    contactId,
    cursor,
    signal,
    kind: "email",
    keep: () => true,
  });
}

// Attachments they sent and drive files they own; nothing is guessed from a
// file's name.
export async function readFiles(
  userId: string,
  emailAccountId: string,
  contactId: string,
  cursor?: string,
  signal: AbortSignal = requestLimit(),
): Promise<Page> {
  return readKind({
    userId,
    emailAccountId,
    contactId,
    cursor,
    signal,
    kind: "file",
    keep: (item, identities) =>
      (item.people ?? []).some(
        (p) =>
          (p.role === "from" || p.role === "owner") &&
          [p.address, p.handle].some(
            (v) => v && identities.includes(v.toLowerCase()),
          ),
      ),
  });
}

async function readKind({
  userId,
  emailAccountId,
  contactId,
  cursor,
  signal,
  kind,
  keep,
}: {
  userId: string;
  emailAccountId: string;
  contactId: string;
  cursor?: string;
  signal: AbortSignal;
  kind: "email" | "file";
  keep: (
    item: SearchResponse["items"][number],
    identities: string[],
  ) => boolean;
}): Promise<Page> {
  const { subject, contact } = await readContact(userId, contactId, signal);
  const identities = identitiesOf(contact);
  if (!identities.length) return { rows: [], omitted: 0, nextCursor: null };
  const lowered = identities.map((v) => v.toLowerCase());
  // The engine cannot filter by who wrote or owns: it is read on, at most
  // five pages, until the page is full or the cursor ends. All reads share the
  // request's limit; when it is over, what was read is the page and the cursor
  // is the one of the next unread page.
  const kept: SearchResponse["items"] = [];
  let next: string | null = cursor ?? null;
  let reads = 0;
  do {
    const result = await viaPeople(() =>
      search(
        subject,
        {
          filters: { people: [identities], kinds: [kind] },
          limit: PAGE,
          ...(next && { cursor: next }),
        },
        { signal },
      ).catch((error) => {
        if (reads > 0 && wasStopped(error, signal)) return null;
        throw error;
      }),
    );
    if (!result) break;
    reads++;
    next = result.next_cursor;
    kept.push(...result.items.filter((i) => keep(i, lowered)));
  } while (next && kept.length < PAGE && reads < MAX_READS && !signal.aborted);
  const { rows } = await activityRows({
    userId,
    emailAccountId,
    personId: subject.personId,
    items: kept,
    copyPlaces: async () => ({ places: new Map(), complete: true }),
    originalsOf: async () => new Set(),
  });
  return { rows, omitted: 0, nextCursor: next };
}

// One look-up for all copies of the page: the person's own items in the dates
// the copies span, read on by cursor until every copy's original is found, the
// list ends or MAX_READS pages are read. Gives the keys of the originals that
// are there and live.
async function originalsOfCopies({
  userId,
  subject,
  identities,
  copies,
  own,
  signal,
}: {
  userId: string;
  subject: EngineClaimSubject;
  identities: string[];
  copies: EngineRow[];
  own: OwnShares;
  signal: AbortSignal;
}) {
  // A copy without a readable date could be anywhere in time, so then the
  // look-up has no date limits and its pages stay the bound. Otherwise the
  // ends are padded by a day so that no rounding of the engine's range can
  // lose an original.
  const times = copies.map((c) =>
    Date.parse(
      c.dates?.sent_at ?? c.dates?.created_at ?? c.dates?.start_at ?? "",
    ),
  );
  const range =
    times.length && times.every((t) => !Number.isNaN(t))
      ? {
          from: new Date(Math.min(...times) - DAY_MS).toISOString(),
          to: new Date(Math.max(...times) + DAY_MS).toISOString(),
        }
      : undefined;
  // A copy of the reader's own is found by its original's source and item id,
  // whichever link the original is on now.
  const wanted = new Map<string, string[]>();
  for (const c of copies) {
    const key = `${c.connection_id}|${c.item_id}`;
    const ref = own.originalOf.get(key) ?? key;
    wanted.set(ref, [...(wanted.get(ref) ?? []), key]);
  }
  const found = new Set<string>();
  let next = null as string | null;
  let reads = 0;
  do {
    const answer: SearchResponse | null = await viaPeople(() =>
      search(
        subject,
        {
          filters: {
            people: [identities],
            ...(range && { dates: range }),
          },
          limit: LOOKUP_LIMIT,
          ...(next && { cursor: next }),
        },
        { signal },
      ).catch((error) => {
        // What earlier pages found stays: a copy twice beats a row gone.
        if (reads > 0) return null;
        throw error;
      }),
    );
    if (!answer) break;
    reads++;
    next = answer.next_cursor;
    const { keptItems } = await keepLiveItems(
      userId,
      subject.personId,
      answer.items.filter((i) => i.op !== "delete"),
    );
    for (const i of keptItems) {
      for (const ref of [`${i.connection_id}|${i.item_id}`, originalRef(i)])
        for (const key of wanted.get(ref) ?? []) found.add(key);
    }
  } while (next && found.size < copies.length && reads < MAX_READS);
  return found;
}

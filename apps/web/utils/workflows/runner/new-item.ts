import { EngineHttpError, findContacts } from "@/utils/engine/client";
import { engineSubjectOfUser } from "@/utils/engine/contacts";
import { searchEngine } from "@/utils/engine/search";
import type { SearchRequest, SearchResponse } from "@/utils/engine/types";
import type { WorkflowTrigger } from "@/utils/engine/workflow-types";
import { LOOK_BACK_MS } from "@/utils/workflows/runner/limits";
import type { ItemRef } from "@/utils/workflows/runner/state";

type NewItemTrigger = Extract<WorkflowTrigger, { type: "new_item" }>;
type FoundItem = SearchResponse["items"][number];

export type ItemFilterContext = {
  // Addresses of the person's own mailboxes, lowercase.
  ownAddresses: Set<string>;
  // The person's own user ids in chats (ChatReadConnection.providerUserId).
  ownChatUserIds: Set<string>;
};

// Words must all match (in title, names and labels, not in the body), tags
// must all match, one inner list of people means any of them, sources mean
// any of them.
export function buildNewItemSearch({
  match,
  since,
  now,
}: {
  match: NewItemTrigger["match"];
  since: Date | null;
  now: Date;
}): SearchRequest {
  const lookBack = now.getTime() - LOOK_BACK_MS;
  const from = new Date(Math.max(since?.getTime() ?? 0, lookBack));
  const filters: NonNullable<SearchRequest["filters"]> = {
    dates: { from: from.toISOString() },
  };
  if (match.sources?.length) {
    filters.source = match.sources as NonNullable<
      SearchRequest["filters"]
    >["source"];
  }
  if (match.people?.length) filters.people = [match.people];
  if (match.tags?.length) filters.item_tags = match.tags;
  if (match.subject_id) filters.project = match.subject_id;
  return {
    ...(match.words?.length && { query: match.words.join(" ") }),
    filters,
    limit: 100,
  };
}

const PAGES_PER_LOOK = 5;

export type NewItemHit = { runKey: string; item: ItemRef; at: Date };

// What matches now, oldest first, following the cursor for a fixed number of
// pages. A tag or project that is gone is no match, not an error.
export async function findNewItems({
  userId,
  match,
  since,
  now,
  context,
}: {
  userId: string;
  match: NewItemTrigger["match"];
  since: Date | null;
  now: Date;
  context: ItemFilterContext;
}): Promise<NewItemHit[]> {
  const request = buildNewItemSearch({ match, since, now });
  const namedAddresses = await addressesOfNames(userId, match.people);
  const from = new Date(request.filters?.dates?.from ?? 0).getTime();
  const hits: NewItemHit[] = [];
  let cursor: string | undefined;
  for (let page = 0; page < PAGES_PER_LOOK; page++) {
    let result: Awaited<ReturnType<typeof searchEngine>>;
    try {
      result = await searchEngine(userId, { ...request, cursor });
    } catch (error) {
      if (error instanceof EngineHttpError && error.status === 404) {
        // A later page that is gone keeps what the earlier pages gave.
        if (page === 0) return [];
        break;
      }
      throw error;
    }
    for (const item of result.items) {
      if (!keepsAsTrigger({ item, match, context, namedAddresses })) continue;
      const at = sentTime(item);
      if (!at || at.getTime() < from) continue;
      hits.push({
        runKey: itemRunKey(item),
        at,
        item: {
          connectionId: item.connection_id,
          itemId: item.item_id,
          kind: item.kind,
          source: item.source,
          threadId: item.container?.thread,
          title: item.title,
          date: at.toISOString(),
          people: item.people?.flatMap((p) => p.address ?? p.handle ?? []),
        },
      });
    }
    if (!result.next_cursor) break;
    cursor = result.next_cursor;
  }
  return hits.sort((a, b) => a.at.getTime() - b.at.getTime());
}

export function sentTime(item: FoundItem) {
  const dates = item.dates;
  const value = dates?.sent_at ?? dates?.created_at ?? dates?.start_at;
  return value ? new Date(value) : null;
}

// Items that never start a run, whatever the match says.
export function keepsAsTrigger({
  item,
  match,
  context,
  namedAddresses = new Map(),
}: {
  item: FoundItem;
  match: NewItemTrigger["match"];
  context: ItemFilterContext;
  // Lowercase name to the lowercase addresses of that person's contact, for
  // people the user has written to.
  namedAddresses?: Map<string, Set<string>>;
}) {
  if ((item as { shared?: boolean }).shared) return false;
  const isMail = item.source === "gmail" || item.source === "microsoft_mail";
  if (item.kind === "file" && (isMail || item.source === "attachment")) {
    return false;
  }
  if (!sentTime(item)) return false;
  if (item.container?.folder === "sent") return false;

  const sender = item.people?.find((p) => p.role === "from");
  if (isMail && sender?.address) {
    if (context.ownAddresses.has(sender.address.toLowerCase())) return false;
  }
  if (item.kind === "message" && sender?.handle) {
    if (context.ownChatUserIds.has(sender.handle)) return false;
  }

  // For mail and chats a named person must be the sender, not only in copy.
  // A shown name of a mail sender is free to choose, so it counts only for an
  // address that belongs to that name already.
  if (match.people?.length && (isMail || item.kind === "message")) {
    const wanted = new Set(match.people.map((p) => p.toLowerCase()));
    if (isMail) {
      const address = sender?.address?.toLowerCase();
      if (!address) return false;
      const name = sender?.name?.toLowerCase();
      const byName =
        !!name && wanted.has(name) && !!namedAddresses.get(name)?.has(address);
      if (!wanted.has(address) && !byName) return false;
    } else {
      const senderIds = [sender?.address, sender?.handle, sender?.name]
        .filter((v): v is string => !!v)
        .map((v) => v.toLowerCase());
      if (!senderIds.some((id) => wanted.has(id))) return false;
    }
  }
  return true;
}

export function itemRunKey(item: { connection_id: string; item_id: string }) {
  return `item:${item.connection_id}:${item.item_id}`;
}

// For each name in match.people (an entry that is not an address), the
// addresses of the contacts with that name to whom the person has written.
// When the contacts can't be read, no name has an address and none starts a run.
async function addressesOfNames(userId: string, people: string[] | undefined) {
  const found = new Map<string, Set<string>>();
  const names = [...new Set((people ?? []).filter((p) => !p.includes("@")))];
  if (!names.length) return found;
  try {
    const subject = await engineSubjectOfUser(userId);
    if (!subject) return found;
    for (const name of names.slice(0, MAX_NAMES)) {
      const key = name.toLowerCase();
      const { contacts } = await findContacts(subject, {
        words: name,
        written_to: true,
        limit: 20,
      });
      const addresses = new Set<string>();
      for (const contact of contacts) {
        if (contact.automatic || contact.me || !contact.written_to) continue;
        const names = [contact.name, ...contact.names];
        if (!names.some((n) => n?.toLowerCase() === key)) continue;
        for (const address of contact.addresses) {
          addresses.add(address.toLowerCase());
        }
      }
      found.set(key, addresses);
    }
  } catch {
    return new Map<string, Set<string>>();
  }
  return found;
}

const MAX_NAMES = 10;

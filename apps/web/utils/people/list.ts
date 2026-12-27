import { findContacts } from "@/utils/engine/client";
import { isMe, ownAddressesOf } from "@/utils/engine/contacts";
import type { EngineContact } from "@/utils/engine/types";
import { requireSubject, viaPeople } from "@/utils/people/access";
import { isFullAddress } from "@/utils/search/engine-sources";

const PAGE = 50;
const MAX_READS = 5;
const MAX_QUERY = 100;

export type PersonRow = {
  id: string;
  name: string | null;
  address: string | null;
  // null: nothing of theirs was read yet, they are only in an address book.
  lastDate: string | null;
};

// People as the engine orders them, newest first. Yourself and automatic
// senders are never in the list (those only in the "Automatic senders" one):
// the engine marks them but cannot filter them, so it is read on, at most
// five pages, until there are 50 people. The cursor lasts for the same
// request only, so the page size never changes.
export async function listPeople(
  userId: string,
  {
    text,
    cursor,
    automatic,
  }: { text?: string; cursor?: string; automatic: boolean },
) {
  const subject = await requireSubject(userId);
  const own = await ownAddressesOf(userId);
  const query = (text ?? "").trim().slice(0, MAX_QUERY);
  const rows: PersonRow[] = [];
  let next: string | null = cursor ?? null;
  let reads = 0;
  do {
    const answer = await viaPeople(() =>
      findContacts(subject, {
        ...(query &&
          (isFullAddress(query) ? { address: query } : { words: query })),
        ...(next && { cursor: next }),
        limit: PAGE,
      }),
    );
    reads++;
    next = answer.next_cursor;
    for (const contact of answer.contacts)
      if (!isMe(contact, own) && contact.automatic === automatic)
        rows.push(rowOf(contact));
  } while (next && rows.length < PAGE && reads < MAX_READS);
  return { rows, nextCursor: next };
}

function rowOf(contact: EngineContact): PersonRow {
  return {
    id: contact.id,
    name: contact.name,
    address: contact.addresses[0] ?? null,
    lastDate: contact.item_count > 0 ? contact.newest_date : null,
  };
}

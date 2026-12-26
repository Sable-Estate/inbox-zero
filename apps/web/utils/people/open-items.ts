import { listOpenItems, search } from "@/utils/engine/client";
import type { EngineClaimSubject } from "@/utils/engine/claim";
import type { EngineOpenItem } from "@/utils/engine/types";
import { requestLimit, viaPeople, wasStopped } from "@/utils/people/access";
import { identitiesOf, readContact } from "@/utils/people/person";
import { keepLiveItems, liveConnections } from "@/utils/engine/search";

const MAX_TITLE_SEARCHES = 20;
const PARALLEL = 5;

export type OpenItemView = {
  thread: string;
  waitingOn: "me" | "them";
  // null: the email's title could not be found; the page says "An email".
  title: string | null;
  date: string | null;
  quiet: boolean;
};

// What is open with this person, in two groups on the page. The engine gives no
// title: it is looked for among the emails of the person first, then by the
// conversation, at most 20 searches, five at a time. Always asked with the id
// the contact call returned: after a join an old id gives an empty list. All
// calls share one time limit; when it is over the items come without titles.
export async function readOpenItems(
  userId: string,
  contactId: string,
  signal: AbortSignal = requestLimit(),
): Promise<OpenItemView[]> {
  const { subject, contact } = await readContact(userId, contactId, signal);
  const { items } = await viaPeople(() =>
    listOpenItems(subject, { contact: contact.id }, { signal }),
  );
  // A mailbox unlinked a moment ago shows nothing.
  const live = new Set(
    (await liveConnections(userId, subject.personId)).map((c) => c.id),
  );
  const open = items.filter((i) => live.has(i.item.connection_id));
  if (!open.length) return [];

  const titles = new Map<string, string>();
  const identities = identitiesOf(contact);
  if (identities.length)
    await remember(userId, subject, titles, signal, {
      filters: { people: [identities], kinds: ["email"] },
      limit: 50,
    });

  const missing = open
    .filter((i) => !titles.has(`${i.item.connection_id}|${i.item.item_id}`))
    .slice(0, MAX_TITLE_SEARCHES);
  for (let at = 0; at < missing.length && !signal.aborted; at += PARALLEL)
    await Promise.all(
      missing.slice(at, at + PARALLEL).map((i) =>
        remember(userId, subject, titles, signal, {
          filters: { thread: i.thread, kinds: ["email"] },
          limit: 50,
        }),
      ),
    );

  return open
    .map((i) => view(i, titles))
    .sort((a, b) => Number(a.quiet) - Number(b.quiet));
}

function view(item: EngineOpenItem, titles: Map<string, string>) {
  return {
    thread: item.thread,
    waitingOn: item.waiting_on,
    title:
      titles.get(`${item.item.connection_id}|${item.item.item_id}`) ?? null,
    date: item.date,
    quiet: item.quiet,
  } satisfies OpenItemView;
}

// Titles only of rows that are the person's to see.
async function remember(
  userId: string,
  subject: EngineClaimSubject,
  titles: Map<string, string>,
  signal: AbortSignal,
  request: Parameters<typeof search>[1],
) {
  const answer = await viaPeople(() =>
    search(subject, request, { signal }).catch((error) => {
      if (wasStopped(error, signal)) return null;
      throw error;
    }),
  );
  if (!answer) return;
  const { keptItems } = await keepLiveItems(
    userId,
    subject.personId,
    answer.items,
  );
  for (const i of keptItems)
    if (i.title) titles.set(`${i.connection_id}|${i.item_id}`, i.title);
}

import prisma from "@/utils/prisma";
import { searchEngine } from "@/utils/engine/search";

const MAX_IDS = 10_000;
const PAGE = 500;

// The ids of the emails that carry a tag (accepted uses only), all pages, at
// most the limit of a message predicate. Throws on any engine failure: the
// caller must never fall back to an unfiltered list.
export async function taggedEmailIds(userId: string, tagId: string) {
  // A removal that waits to be sent already counts, as on the chips (the
  // conversation is the place of an email). A waiting addition cannot be shown:
  // the server holds no map from a conversation to its emails.
  const person = await prisma.enginePerson.findFirst({
    where: { userId, retiredAt: null },
    select: { id: true },
  });
  const notOn = new Set(
    (person
      ? await prisma.engineTagChange.findMany({
          where: {
            personId: person.id,
            tagId,
            refKind: "thread",
            state: { not: "on" },
          },
          select: { connectionId: true, ref: true },
          take: 10_000,
        })
      : []
    ).map((w) => `${w.connectionId}|${w.ref}`),
  );
  const ids: string[] = [];
  let cursor: string | undefined;
  do {
    const page = await searchEngine(userId, {
      filters: { item_tags: [tagId], kinds: ["email"] },
      limit: PAGE,
      cursor,
    });
    for (const item of page.items) {
      const thread = item.container?.thread ?? item.links?.provider_thread_id;
      if (thread && notOn.has(`${item.connection_id}|${thread}`)) continue;
      ids.push(item.item_id);
    }
    cursor = page.next_cursor ?? undefined;
  } while (cursor && ids.length < MAX_IDS);
  return {
    ids: ids.slice(0, MAX_IDS),
    truncated: !!cursor || ids.length > MAX_IDS,
  };
}

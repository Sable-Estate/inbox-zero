import { searchEngine } from "@/utils/engine/search";

const MAX_IDS = 10_000;
const PAGE = 500;

// The ids of the emails that carry a tag (accepted uses only), all pages, at
// most the limit of a message predicate. Throws on any engine failure: the
// caller must never fall back to an unfiltered list.
export async function taggedEmailIds(userId: string, tagId: string) {
  const ids: string[] = [];
  let cursor: string | undefined;
  do {
    const page = await searchEngine(userId, {
      filters: { item_tags: [tagId], kinds: ["email"] },
      limit: PAGE,
      cursor,
    });
    for (const item of page.items) ids.push(item.item_id);
    cursor = page.next_cursor ?? undefined;
  } while (cursor && ids.length < MAX_IDS);
  return {
    ids: ids.slice(0, MAX_IDS),
    truncated: !!cursor || ids.length > MAX_IDS,
  };
}

import prisma from "@/utils/prisma";
import { searchEngine } from "@/utils/engine/search";
import { waitingItemsOfTag } from "@/utils/engine/tags/waiting-for-tag";
import { fileConnectionKey } from "@/utils/engine/store-feeds/files";
import type { EngineSource } from "@/utils/engine/types";

const MAX_FILES = 10_000;
const PAGE = 500;

// The files that carry a tag, as [our connection key, provider file id]: the
// form the files table is searched by. Throws on any engine failure: the
// caller must never show an unfiltered list instead.
export async function taggedFileKeys(userId: string, tagId: string) {
  // Read first: a press that is sent meanwhile is then in the engine's answer.
  const waiting = await waitingItemsOfTag(userId, tagId);
  const found: { connectionId: string; fileId: string }[] = [];
  let cursor: string | undefined;
  do {
    const page = await searchEngine(userId, {
      filters: { item_tags: [tagId], kinds: ["file"] },
      limit: PAGE,
      cursor,
    });
    for (const item of page.items)
      found.push({ connectionId: item.connection_id, fileId: item.item_id });
    cursor = page.next_cursor ?? undefined;
  } while (cursor && found.length < MAX_FILES);

  // What waits to be sent counts, as in the chips.
  const accepted = found.filter(
    (f) => !waiting.notOn.has(`${f.connectionId}|${f.fileId}`),
  );
  for (const w of waiting.on)
    accepted.push({ connectionId: w.connectionId, fileId: w.ref });

  const person = await prisma.enginePerson.findFirst({
    where: { userId, retiredAt: null },
    select: { id: true },
  });
  const connections = await prisma.engineConnection.findMany({
    where: {
      id: { in: [...new Set(accepted.map((f) => f.connectionId))] },
      personId: person?.id ?? "none",
    },
    select: { id: true, source: true, sourceRowId: true },
  });
  const keyOf = new Map(
    connections.map((c) => [
      c.id,
      fileConnectionKey(c.source as EngineSource, c.sourceRowId),
    ]),
  );
  const byKey = new Map<string, string[]>();
  for (const f of accepted) {
    const key = keyOf.get(f.connectionId);
    if (key) byKey.set(key, [...(byKey.get(key) ?? []), f.fileId]);
  }
  return [...byKey].map(([connectionKey, fileIds]) => ({
    connectionKey,
    fileIds,
  }));
}

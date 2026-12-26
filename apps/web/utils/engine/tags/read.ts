import prisma from "@/utils/prisma";
import { listTags, readTags } from "@/utils/engine/client";
import { getEngineConfig } from "@/utils/engine/config";
import { placeKey, type TagPlace } from "@/utils/engine/tags/place-types";
import { resolvePlaces } from "@/utils/engine/tags/places";
import type { TagUse } from "@/utils/engine/types";

export type PlaceTags = {
  // false: the engine is off or nothing of the person is indexed.
  enabled: boolean;
  tags: Record<string, TagUse[]>;
  // Places that can carry no tag (no feed, or no link any more).
  unavailable: string[];
};

const OFF: PlaceTags = { enabled: false, tags: {}, unavailable: [] };

// The tags of the given places: the engine's answer with the wishes that are
// still waiting laid over it. Asks nothing when there is nothing to ask.
export async function readPlaceTags(
  userId: string,
  places: TagPlace[],
  { offline = false }: { offline?: boolean } = {},
): Promise<PlaceTags> {
  const subjectConfig = getEngineConfig();
  if (!subjectConfig || places.length === 0) return OFF;
  const resolved = await resolvePlaces(userId, places);
  if (!resolved) return OFF;
  const { subject, targets } = resolved;

  const items: { connection_id: string; item_id: string }[] = [];
  const threads: { connection_id: string; thread: string }[] = [];
  const unavailable: string[] = [];
  for (const place of places) {
    const key = placeKey(place);
    const list = targets.get(key) ?? [];
    if (list.length === 0) unavailable.push(key);
    for (const t of list) {
      if (t.refKind === "item")
        items.push({ connection_id: t.connectionId, item_id: t.ref });
      else threads.push({ connection_id: t.connectionId, thread: t.ref });
    }
  }
  if (items.length + threads.length === 0)
    return { enabled: true, tags: {}, unavailable };

  // Offline: only the waiting wishes count (to know what a press changed).
  const answer = offline
    ? { items: [], threads: [] }
    : await readTags(subject, {
        ...(items.length && { items }),
        ...(threads.length && { threads }),
      });
  const engineTags = new Map<string, TagUse[]>();
  for (const i of answer.items)
    engineTags.set(`item|${i.connection_id}|${i.item_id}`, i.tags);
  for (const t of answer.threads)
    engineTags.set(`thread|${t.connection_id}|${t.thread}`, t.tags);

  const waiting = await prisma.engineTagChange.findMany({
    where: {
      personId: subject.personId,
      connectionId: {
        in: [
          ...new Set([...targets.values()].flat().map((t) => t.connectionId)),
        ],
      },
      ref: { in: [...targets.values()].flat().map((t) => t.ref) },
    },
  });
  const known = new Map<string, TagUse>();
  for (const uses of engineTags.values())
    for (const u of uses) if (u.id) known.set(u.id, u);
  if (!offline && waiting.some((w) => !known.has(w.tagId))) {
    for (const t of (await listTags(subject)).tags)
      known.set(t.id, { id: t.id, name: t.name, kind: t.kind });
  }

  const result: Record<string, TagUse[]> = {};
  for (const place of places) {
    const key = placeKey(place);
    const merged = new Map<string, TagUse>();
    const derived: TagUse[] = [];
    for (const t of targets.get(key) ?? []) {
      const uses =
        engineTags.get(`${t.refKind}|${t.connectionId}|${t.ref}`) ?? [];
      for (const u of uses) {
        if (!u.id) {
          derived.push(u);
          continue;
        }
        const prev = merged.get(u.id);
        if (!prev || (prev.suggested && !u.suggested)) merged.set(u.id, u);
      }
      for (const w of waiting) {
        if (
          w.connectionId !== t.connectionId ||
          w.refKind !== t.refKind ||
          w.ref !== t.ref
        )
          continue;
        if (w.state === "off") merged.delete(w.tagId);
        else {
          const tag =
            known.get(w.tagId) ??
            (offline
              ? { id: w.tagId, name: "", kind: "topic" as const }
              : undefined);
          if (tag)
            merged.set(w.tagId, {
              id: tag.id,
              name: tag.name,
              kind: tag.kind,
              ...(w.state === "suggested" && { suggested: true }),
            });
        }
      }
    }
    result[key] = [...derived.filter(uniqueDerived()), ...merged.values()].sort(
      byOrder,
    );
  }
  return { enabled: true, tags: result, unavailable };
}

function uniqueDerived() {
  const seen = new Set<string>();
  return (u: TagUse) => {
    const key = `${u.kind}|${u.name}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  };
}

// Accepted tags before suggested ones; project tags first among them.
function byOrder(a: TagUse, b: TagUse) {
  return (
    Number(!!a.suggested) - Number(!!b.suggested) ||
    Number(b.derived === true) - Number(a.derived === true)
  );
}

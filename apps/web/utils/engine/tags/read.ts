import prisma from "@/utils/prisma";
import { EngineHttpError, listTags, readTags } from "@/utils/engine/client";
import { getEngineConfig } from "@/utils/engine/config";
import { placeKey, type TagPlace } from "@/utils/engine/tags/place-types";
import { isIndexed, resolvePlaces } from "@/utils/engine/tags/places";
import type { TagState } from "@/utils/engine/tags/changes";
import type { TagUse } from "@/utils/engine/types";

export type PlaceTags = {
  // false: the engine is off or nothing of the person is indexed.
  enabled: boolean;
  // true: the engine did not answer; only what waits to be sent is laid out.
  stale: boolean;
  tags: Record<string, TagUse[]>;
  // The wishes that wait, per place and tag id (what a press changed).
  waiting: Record<string, Record<string, TagState>>;
  // Places that can carry no tag (no feed, or no link any more).
  unavailable: string[];
};

const OFF: PlaceTags = {
  enabled: false,
  stale: false,
  tags: {},
  waiting: {},
  unavailable: [],
};

// The tags of the given places: the engine's answer with the wishes that are
// still waiting laid over it. Asks nothing when there is nothing to ask. When
// the engine does not answer, the places keep what waits (the chip stays).
export async function readPlaceTags(
  userId: string,
  places: TagPlace[],
  { offline = false }: { offline?: boolean } = {},
): Promise<PlaceTags> {
  if (!getEngineConfig() || places.length === 0) return OFF;
  const resolved = await resolvePlaces(userId, places);
  if (!resolved) return OFF;
  const { subject, targets } = resolved;

  const indexed = new Set(
    (
      await prisma.engineConnection.findMany({
        where: { personId: subject.personId, retiredAt: null, ...isIndexed },
        select: { id: true },
      })
    ).map((c) => c.id),
  );
  const items: { connection_id: string; item_id: string }[] = [];
  const threads: { connection_id: string; thread: string }[] = [];
  const unavailable: string[] = [];
  for (const place of places) {
    const key = placeKey(place);
    const list = targets.get(key) ?? [];
    if (list.length === 0) unavailable.push(key);
    for (const t of list) {
      if (!indexed.has(t.connectionId)) continue;
      if (t.refKind === "item")
        items.push({ connection_id: t.connectionId, item_id: t.ref });
      else threads.push({ connection_id: t.connectionId, thread: t.ref });
    }
  }
  if (items.length + threads.length === 0)
    return { ...OFF, enabled: true, unavailable };

  let stale = offline;
  let answer: Awaited<ReturnType<typeof readTags>> = { items: [], threads: [] };
  if (!offline) {
    try {
      answer = await readTags(subject, {
        ...(items.length && { items }),
        ...(threads.length && { threads }),
      });
    } catch (error) {
      // Nothing of this person is known to the engine yet: as if it were off.
      if (isForbidden(error)) return OFF;
      stale = true;
    }
  }
  const engineTags = new Map<string, TagUse[]>();
  for (const i of answer.items)
    engineTags.set(`item|${i.connection_id}|${i.item_id}`, i.tags);
  for (const t of answer.threads)
    engineTags.set(`thread|${t.connection_id}|${t.thread}`, t.tags);

  const all = [...targets.values()].flat();
  const waiting = await prisma.engineTagChange.findMany({
    where: {
      personId: subject.personId,
      connectionId: { in: [...new Set(all.map((t) => t.connectionId))] },
      ref: { in: all.map((t) => t.ref) },
    },
  });
  const known = new Map<string, TagUse>();
  for (const uses of engineTags.values())
    for (const u of uses) if (u.id) known.set(u.id, u);
  if (!stale && waiting.some((w) => !known.has(w.tagId))) {
    try {
      for (const t of (await listTags(subject)).tags)
        known.set(t.id, { id: t.id, name: t.name, kind: t.kind });
    } catch {
      // Only the names are missing: the page fills them from the tags it holds.
    }
  }

  const result: Record<string, TagUse[]> = {};
  const waitingByPlace: Record<string, Record<string, TagState>> = {};
  for (const place of places) {
    const key = placeKey(place);
    const merged = new Map<string, TagUse>();
    const derived = new Map<string, TagUse>();
    waitingByPlace[key] = {};
    for (const t of targets.get(key) ?? []) {
      for (const u of engineTags.get(
        `${t.refKind}|${t.connectionId}|${t.ref}`,
      ) ?? []) {
        if (!u.id) {
          derived.set(`${u.kind}|${u.name}`, u);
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
        waitingByPlace[key][w.tagId] = w.state as TagState;
        if (w.state === "off") merged.delete(w.tagId);
        else {
          // A name the engine could not give stays empty; the client fills it
          // from the tags it already holds.
          const tag = known.get(w.tagId);
          merged.set(w.tagId, {
            id: w.tagId,
            name: tag?.name ?? "",
            kind: tag?.kind ?? "topic",
            ...(w.state === "suggested" && { suggested: true }),
          });
        }
      }
    }
    result[key] = [...derived.values(), ...merged.values()].sort(byOrder);
  }
  return {
    enabled: true,
    stale,
    tags: result,
    waiting: waitingByPlace,
    unavailable,
  };
}

export function isForbidden(error: unknown) {
  return error instanceof EngineHttpError && error.code === "person_forbidden";
}

// Accepted tags before suggested ones; project tags first among them.
function byOrder(a: TagUse, b: TagUse) {
  return (
    Number(!!a.suggested) - Number(!!b.suggested) ||
    Number(b.derived === true) - Number(a.derived === true)
  );
}

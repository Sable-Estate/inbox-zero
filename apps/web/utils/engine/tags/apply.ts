import {
  createTag,
  deleteTag,
  listTags,
  putTagOn,
  renameTag,
} from "@/utils/engine/client";
import { requireEngineConfig } from "@/utils/engine/config";
import {
  queueTagChanges,
  sendTagChanges,
  type TagState,
  type TagWish,
} from "@/utils/engine/tags/changes";
import { placeKey, type TagPlace } from "@/utils/engine/tags/place-types";
import { resolvePlaces } from "@/utils/engine/tags/places";
import { readPlaceTags } from "@/utils/engine/tags/read";
import { searchEngine } from "@/utils/engine/search";
import prisma from "@/utils/prisma";
import type { EngineTag, TagKind } from "@/utils/engine/types";

// What a place had before a press, and how to get back there.
export type TagBefore = {
  place: TagPlace;
  tagId: string;
  state: TagState;
  prelude?: TagState;
};

export type TagStateEntry = TagBefore;

// A press on many places for one tag. Nothing waits for the engine: the wish
// is stored, one send is tried, and the rest is the cron's.
export async function setTagOnPlaces({
  userId,
  places,
  tagId,
  state,
}: {
  userId: string;
  places: TagPlace[];
  tagId: string;
  state: TagState;
}): Promise<{ before: TagBefore[] }> {
  requireEngineConfig();
  // A press never waits for the engine: when it does not answer, what was
  // waiting is the best knowledge of what the places had.
  const current = await readPlaceTags(userId, places).catch(() =>
    readPlaceTags(userId, places, { offline: true }),
  );
  const before: TagBefore[] = places.map((place) => {
    const use = current.tags[placeKey(place)]?.find((u) => u.id === tagId);
    const was: TagState = !use ? "off" : use.suggested ? "suggested" : "on";
    return {
      place,
      tagId,
      state: was,
      // A refused suggestion comes back as on, then as suggested.
      ...(was === "suggested" && state === "off" && { prelude: "on" as const }),
      ...(was === "suggested" && state === "on" && { prelude: "off" as const }),
    };
  });
  await applyTagStates({
    userId,
    entries: places.map((place) => ({ place, tagId, state })),
  });
  return { before };
}

// The wishes, per place and tag, each with its own state.
export async function applyTagStates({
  userId,
  entries,
}: {
  userId: string;
  entries: TagStateEntry[];
}) {
  requireEngineConfig();
  const resolved = await resolvePlaces(
    userId,
    entries.map((e) => e.place),
  );
  if (!resolved) return { applied: 0 };
  const wishes: TagWish[] = [];
  for (const entry of entries) {
    for (const target of resolved.targets.get(placeKey(entry.place)) ?? [])
      wishes.push({
        target,
        tagId: entry.tagId,
        state: entry.state,
        prelude: entry.prelude,
      });
  }
  await queueTagChanges({ personId: resolved.subject.personId, wishes });
  await sendTagChanges({
    subject: resolved.subject,
    connectionIds: [...new Set(wishes.map((w) => w.target.connectionId))],
    refs: [...new Set(wishes.map((w) => w.target.ref))],
  });
  return { applied: wishes.length };
}

export async function getSubject(userId: string) {
  requireEngineConfig();
  const person = await prisma.enginePerson.findFirst({
    where: { userId, retiredAt: null },
  });
  return person ? { personId: person.id, orgId: person.orgId } : null;
}

export async function listPersonTags(userId: string): Promise<EngineTag[]> {
  const subject = await getSubject(userId);
  if (!subject) return [];
  return (await listTags(subject)).tags.map(({ id, name, kind }) => ({
    id,
    name,
    kind,
  }));
}

// Makes the tag (or finds the one of that name) and puts it on the places.
export async function createTagOnPlaces({
  userId,
  name,
  kind,
  places,
}: {
  userId: string;
  name: string;
  kind: TagKind;
  places: TagPlace[];
}) {
  const subject = await getSubject(userId);
  if (!subject) return null;
  const existed = (await listTags(subject)).tags.some(
    (t) => t.kind === kind && t.name.toLowerCase() === name.toLowerCase(),
  );
  const made = await createTag(subject, { name, kind });
  const tag = { id: made.id, name: made.name, kind: made.kind };
  const { before } = await setTagOnPlaces({
    userId,
    places,
    tagId: tag.id,
    state: "on",
  });
  return { tag, created: !existed, before };
}

export async function renamePersonTag(
  userId: string,
  tagId: string,
  name: string,
) {
  const subject = await getSubject(userId);
  if (!subject) return null;
  const tag = await renameTag(subject, tagId, name);
  return { id: tag.id, name: tag.name, kind: tag.kind };
}

// Returns what had the tag so that an Undo can put it back: accepted uses by
// engine item (at most 10,000). Suggestions cannot be listed by the engine.
export async function deletePersonTag(userId: string, tagId: string) {
  const subject = await getSubject(userId);
  if (!subject) return null;
  const tag = (await listTags(subject)).tags.find((t) => t.id === tagId);
  const uses = await taggedItems(userId, tagId);
  await deleteTag(subject, tagId);
  await prisma.engineTagChange.deleteMany({
    where: { personId: subject.personId, tagId },
  });
  return tag ? { tag: { name: tag.name, kind: tag.kind }, uses } : null;
}

export async function restoreDeletedTag({
  userId,
  name,
  kind,
  uses,
}: {
  userId: string;
  name: string;
  kind: TagKind;
  uses: { connectionId: string; itemId: string }[];
}) {
  const subject = await getSubject(userId);
  if (!subject) return null;
  const mine = await prisma.engineConnection.findMany({
    where: {
      personId: subject.personId,
      retiredAt: null,
      id: { in: [...new Set(uses.map((u) => u.connectionId))] },
    },
    select: { id: true },
  });
  const allowed = new Set(mine.map((c) => c.id));
  const tag = await createTag(subject, { name, kind });
  const wanted = uses.filter((u) => allowed.has(u.connectionId));
  for (let i = 0; i < wanted.length; i += 500) {
    await putTagOn(subject, tag.id, {
      items: wanted.slice(i, i + 500).map((u) => ({
        connection_id: u.connectionId,
        item_id: u.itemId,
      })),
    });
  }
  return { id: tag.id, name: tag.name, kind: tag.kind };
}

// Deletes the tag if nothing has it: the Undo of a tag that was just made.
export async function deleteTagIfUnused(userId: string, tagId: string) {
  const subject = await getSubject(userId);
  if (!subject) return { deleted: false };
  await sendTagChanges({ subject });
  const waiting = await prisma.engineTagChange.count({
    where: { personId: subject.personId, tagId, state: { not: "off" } },
  });
  if (waiting > 0) return { deleted: false };
  const found = await searchEngine(userId, {
    filters: { item_tags: [tagId] },
    limit: 1,
  });
  if (found.items.length > 0) return { deleted: false };
  await deleteTag(subject, tagId);
  await prisma.engineTagChange.deleteMany({
    where: { personId: subject.personId, tagId },
  });
  return { deleted: true };
}

async function taggedItems(userId: string, tagId: string) {
  const uses: { connectionId: string; itemId: string }[] = [];
  let cursor: string | undefined;
  do {
    const page = await searchEngine(userId, {
      filters: { item_tags: [tagId] },
      limit: 500,
      cursor,
    });
    for (const i of page.items)
      uses.push({ connectionId: i.connection_id, itemId: i.item_id });
    cursor = page.next_cursor ?? undefined;
  } while (cursor && uses.length < 10_000);
  return uses.slice(0, 10_000);
}

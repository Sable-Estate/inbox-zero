import {
  createTag,
  deleteTag,
  EngineHttpError,
  listTags,
  decideTagSuggestion,
  renameTag,
  undoDecision,
} from "@/utils/engine/client";
import { requireEngineConfig } from "@/utils/engine/config";
import {
  dropWaitingChanges,
  queueTagChanges,
  sendTagChanges,
  type TagRef,
  type TagState,
  type TagWish,
} from "@/utils/engine/tags/changes";
import type { EngineClaimSubject } from "@/utils/engine/claim";
import { placeKey, type TagPlace } from "@/utils/engine/tags/place-types";
import {
  activeConnections,
  resolvePlaces,
  type TagTarget,
} from "@/utils/engine/tags/places";
import { readPlaceTags } from "@/utils/engine/tags/read";
import { searchEngine } from "@/utils/engine/search";
import prisma from "@/utils/prisma";
import type { EngineTag, TagKind, TagTargets } from "@/utils/engine/types";
import { createScopedLogger } from "@/utils/logger";

const logger = createScopedLogger("engine-tags");
const DECISION_PART_SIZE = 500;

class NoDecisionError extends Error {}

// Some parts of a click stay decided: the person is told so.
export class PartlyChangedError extends Error {}

// A press answers within seconds even when the engine hangs: the state before
// is read for a moment at most, and one send is tried for a moment at most.
const READ_BEFORE_MS = 2000;
const SEND_NOW_MS = 2500;
const UNDO_GRACE_MS = 15_000;

// What a place had before a press, and how to get back there. "unknown": the
// engine did not answer and nothing waited; Undo then only takes back a press
// that has not gone yet.
export type TagBefore = {
  place: TagPlace;
  tagId: string;
  state: TagState | "unknown";
  prelude?: "on,off";
  // The engine's decision for a refused suggestion: undoing it is the one way
  // back that the engine keeps right.
  decisionIds?: string[];
};

export type TagStateEntry = TagBefore;

// A use of a tag by an engine place: ids only, so an Undo of a delete can put
// it back.
export type TagUseRef = TagRef;

// A press on many places for one tag. The wish is stored first, one send is
// tried, and the rest is the cron's.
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
}): Promise<{ before: TagBefore[]; settled: boolean }> {
  requireEngineConfig();
  const current = await within(
    READ_BEFORE_MS,
    readPlaceTags(userId, places),
  ).then((read) => read ?? readPlaceTags(userId, places, { offline: true }));
  const before: TagBefore[] = places.map((place) => {
    const key = placeKey(place);
    let was: TagState | "unknown";
    if (current.stale) {
      // Only what waits is known: anything else could be either.
      was = current.waiting[key]?.[tagId] ?? "unknown";
    } else {
      const use = current.tags[key]?.find((u) => u.id === tagId);
      was = !use ? "off" : use.suggested ? "suggested" : "on";
    }
    return {
      place,
      tagId,
      state: was,
      // A suggestion comes back as on, off (clears a refusal), then suggested.
      ...(was === "suggested" &&
        state !== "suggested" && { prelude: "on,off" as const }),
    };
  });
  const refused =
    state === "off" || state === "on"
      ? await decideSuggestions(
          userId,
          tagId,
          before.filter((b) => b.state === "suggested").map((b) => b.place),
          state === "off" ? "refuse" : "accept",
        )
      : null;
  for (const entry of before)
    if (refused?.has(placeKey(entry.place)))
      entry.decisionIds = refused.get(placeKey(entry.place));
  const rest = places.filter((place) => !refused?.has(placeKey(place)));
  if (rest.length === 0) return { before, settled: true };
  // When the state before is not known, an Undo can only take back a press that
  // has not gone yet: the send waits a moment for it.
  const { settled } = await applyTagStates({
    userId,
    entries: rest.map((place) => ({ place, tagId, state })),
    delaySend: before.some((b) => b.state === "unknown"),
  });
  return { before, settled };
}

// The wishes, per place and tag, each with its own state.
export async function applyTagStates({
  userId,
  entries,
  delaySend = false,
}: {
  userId: string;
  entries: TagStateEntry[];
  delaySend?: boolean;
}) {
  requireEngineConfig();
  const resolved = await resolvePlaces(
    userId,
    entries.map((e) => e.place),
  );
  if (!resolved) return { applied: 0, settled: false, outdated: true };
  const wishes: TagWish[] = [];
  for (const entry of entries) {
    if (entry.decisionIds && entry.state === "suggested") continue;
    const targets = resolved.targets.get(placeKey(entry.place)) ?? [];
    if (entry.state === "unknown") {
      await dropWaitingChanges({
        personId: resolved.subject.personId,
        targets,
        tagId: entry.tagId,
      });
      continue;
    }
    for (const target of targets)
      wishes.push({
        target,
        tagId: entry.tagId,
        state: entry.state,
        prelude: entry.prelude,
      });
  }
  await queueTagChanges({
    personId: resolved.subject.personId,
    wishes,
    delayMs: delaySend ? UNDO_GRACE_MS : 0,
  });
  if (!delaySend)
    await within(
      SEND_NOW_MS,
      sendTagChanges({
        subject: resolved.subject,
        connectionIds: [...new Set(wishes.map((w) => w.target.connectionId))],
        refs: [...new Set(wishes.map((w) => w.target.ref))],
      }),
    );
  // The decisions come last: what the engine does not answer for must not keep
  // the other entries from being put back. An outdated one leaves its places
  // as they are, which is not "done" for the screen.
  const decided = await undoDecisions(resolved.subject, entries);
  // Nothing waits any more for these places: the engine has the press.
  const waiting = wishes.length
    ? await prisma.engineTagChange.count({
        where: {
          personId: resolved.subject.personId,
          OR: wishes.map((w) => ({
            connectionId: w.target.connectionId,
            refKind: w.target.refKind,
            ref: w.target.ref,
            tagId: w.tagId,
          })),
        },
      })
    : 0;
  return {
    applied: wishes.length,
    settled: waiting === 0 && decided,
    outdated: !decided,
  };
}

// A suggestion refused or accepted as a decision, so that undoing the decision
// puts the suggestion back. Returns the places it settled (place key to
// decision ids); the others go the plain way, as does everything when the
// engine does not know the form (400 invalid_request) or does not answer in
// time. Any other error is the person's to be told.
// The same click twice is one decision, so a late first answer is asked again.
async function decideSuggestions(
  userId: string,
  tagId: string,
  places: TagPlace[],
  answer: "refuse" | "accept",
) {
  if (places.length === 0) return null;
  const resolved = await resolvePlaces(userId, places);
  if (!resolved) return null;
  const targets = new Map<string, TagTarget>();
  const handled: { key: string; refs: TagTarget[] }[] = [];
  for (const place of places) {
    const key = placeKey(place);
    const refs = resolved.targets.get(key) ?? [];
    if (refs.length === 0) continue;
    handled.push({ key, refs });
    for (const t of refs)
      targets.set(`${t.connectionId}|${t.refKind}|${t.ref}`, t);
  }
  if (handled.length === 0) return null;
  const all = [...targets.values()];
  const items = all
    .filter((t) => t.refKind === "item")
    .map((t) => ({ connection_id: t.connectionId, item_id: t.ref }));
  const threads = all
    .filter((t) => t.refKind === "thread")
    .map((t) => ({ connection_id: t.connectionId, thread: t.ref }));
  // A press that still waits would be sent after the decision and overtake it.
  const waiting = await prisma.engineTagChange.count({
    where: {
      personId: resolved.subject.personId,
      tagId,
      OR: all.map((t) => ({
        connectionId: t.connectionId,
        refKind: t.refKind,
        ref: t.ref,
      })),
    },
  });
  if (waiting > 0) return null;
  // The engine takes at most this many items and as many threads in one
  // decision; a larger click goes in parts that one undo takes back together.
  const itemParts = chunks(items);
  const threadParts = chunks(threads);
  const parts: TagTargets[] = Array.from(
    { length: Math.max(itemParts.length, threadParts.length) },
    (_, i) => ({
      ...(itemParts[i] && { items: itemParts[i] }),
      ...(threadParts[i] && { threads: threadParts[i] }),
    }),
  );
  const made: string[] = [];
  try {
    for (const part of parts) {
      let id: string | undefined;
      for (let attempt = 0; attempt < 2 && !id; attempt++) {
        let failure: unknown;
        const decided = await within(
          SEND_NOW_MS,
          decideTagSuggestion(
            resolved.subject,
            tagId,
            answer,
            part,
            SEND_NOW_MS,
          ).catch((error) => {
            failure = error;
            throw error;
          }),
        );
        if (failure) throw failure;
        id = decided?.decision?.id;
      }
      // No answer in time, twice: the press goes the plain way.
      if (!id) throw new NoDecisionError();
      made.push(id);
    }
  } catch (error) {
    let notTakenBack = 0;
    for (const id of made)
      await undoDecision(resolved.subject, id).catch((undoError) => {
        // 404 and 409: the engine has nothing of this decision left to undo.
        if (
          undoError instanceof EngineHttpError &&
          (undoError.status === 404 || undoError.status === 409)
        )
          return;
        notTakenBack++;
      });
    if (notTakenBack > 0) {
      logger.warn("Tag decision partly done and not taken back", {
        status: error instanceof EngineHttpError ? error.status : "error",
        code: error instanceof EngineHttpError ? error.code : undefined,
        partsLeft: notTakenBack,
      });
      throw new PartlyChangedError();
    }
    if (error instanceof NoDecisionError) return null;
    // Only an engine that does not know the new form is asked the old way.
    if (
      error instanceof EngineHttpError &&
      error.status === 400 &&
      error.code === "invalid_request"
    )
      return null;
    logger.warn("Tag decision not sent", {
      status: error instanceof EngineHttpError ? error.status : "error",
      code: error instanceof EngineHttpError ? error.code : undefined,
    });
    throw error;
  }
  const partOf = new Map<string, number>();
  parts.forEach((part, i) => {
    for (const item of part.items ?? [])
      partOf.set(`${item.connection_id}|item|${item.item_id}`, i);
    for (const t of part.threads ?? [])
      partOf.set(`${t.connection_id}|thread|${t.thread}`, i);
  });
  return new Map(
    handled.map((h) => [
      h.key,
      [
        ...new Set(
          h.refs.map(
            (t) =>
              made[
                partOf.get(`${t.connectionId}|${t.refKind}|${t.ref}`) as number
              ],
          ),
        ),
      ],
    ]),
  );
}

// Undo of a decision: it is undone. A decision that was decided again since
// answers undo_outdated and nothing changes (the screen reads the tags as they
// really are); one the engine does not know is the same. Says whether all of
// them were undone. A 403 is a person changed by a merge: it never succeeds.
async function undoDecisions(
  subject: EngineClaimSubject,
  entries: TagStateEntry[],
) {
  const ids = new Set(
    entries
      .filter((e) => e.decisionIds && e.state === "suggested")
      .flatMap((e) => e.decisionIds as string[]),
  );
  let allUndone = true;
  let failure: unknown;
  for (const id of ids) {
    try {
      await undoDecision(subject, id);
    } catch (error) {
      if (
        error instanceof EngineHttpError &&
        (error.status === 409 || error.status === 404 || error.status === 403)
      ) {
        allUndone = false;
        continue;
      }
      failure ??= error;
    }
  }
  if (failure) throw failure;
  return allUndone;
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
  const { before, settled } = await setTagOnPlaces({
    userId,
    places,
    tagId: tag.id,
    state: "on",
  });
  return { tag, created: !existed, before, settled };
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
// engine item and the presses that still wait (at most 10,000 together).
// Suggestions cannot be listed by the engine and are not given back.
export async function deletePersonTag(userId: string, tagId: string) {
  const subject = await getSubject(userId);
  if (!subject) return null;
  const tag = (await listTags(subject)).tags.find((t) => t.id === tagId);
  const { uses, more } = await taggedItems(userId, tagId);
  const pressed = await prisma.engineTagChange.findMany({
    where: { personId: subject.personId, tagId },
    select: { connectionId: true, refKind: true, ref: true, state: true },
    take: MAX_USES + 1,
  });
  const waiting = pressed.filter((w) => w.state === "on");
  // A removal that has not gone yet: the person no longer had it there. An
  // email's removal waits by conversation, so it also hides the single emails
  // of that conversation.
  // A waiting suggestion is not an accepted use either.
  const removed = new Set(
    pressed
      .filter((w) => w.state !== "on")
      .map((w) => `${w.connectionId}|${w.refKind}|${w.ref}`),
  );
  await deleteTagUnlessGone(subject, tagId);
  await prisma.engineTagChange.deleteMany({
    where: { personId: subject.personId, tagId },
  });
  const all = [
    ...uses.filter(
      (u) => !removed.has(`${u.connectionId}|${u.refKind}|${u.ref}`),
    ),
    ...waiting.map((w) => ({
      connectionId: w.connectionId,
      refKind: w.refKind as TagRef["refKind"],
      ref: w.ref,
    })),
  ];
  const seen = new Set<string>();
  const unique = all.filter((u) => {
    const key = `${u.connectionId}|${u.refKind}|${u.ref}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  return tag
    ? {
        tag: { name: tag.name, kind: tag.kind },
        uses: unique.slice(0, MAX_USES),
        truncated:
          more || pressed.length > MAX_USES || unique.length > MAX_USES,
      }
    : null;
}

// The tag is made again and its uses are stored as presses, so that what the
// engine cannot take now arrives later from the cron.
export async function restoreDeletedTag({
  userId,
  name,
  kind,
  uses,
}: {
  userId: string;
  name: string;
  kind: TagKind;
  uses: TagUseRef[];
}) {
  const subject = await getSubject(userId);
  if (!subject) return null;
  const live = new Set(
    (await activeConnections(userId, subject.personId)).map((c) => c.id),
  );
  const tag = await createTag(subject, { name, kind });
  const wishes: TagWish[] = uses
    .filter((u) => live.has(u.connectionId))
    .map((target) => ({ target, tagId: tag.id, state: "on" as const }));
  await queueTagChanges({ personId: subject.personId, wishes });
  await within(
    SEND_NOW_MS,
    sendTagChanges({
      subject,
      connectionIds: [...new Set(wishes.map((w) => w.target.connectionId))],
    }),
  );
  return { id: tag.id, name: tag.name, kind: tag.kind };
}

// Deletes the tag if nothing has it: the Undo of a tag that was just made.
export async function deleteTagIfUnused(userId: string, tagId: string) {
  const subject = await getSubject(userId);
  if (!subject) return { deleted: false };
  await within(SEND_NOW_MS, sendTagChanges({ subject }));
  const waiting = await prisma.engineTagChange.count({
    where: { personId: subject.personId, tagId, state: { not: "off" } },
  });
  if (waiting > 0) return { deleted: false };
  // A page may come back empty when its items belong to links that are gone,
  // so the pages are followed to the end.
  let cursor: string | undefined;
  for (let page = 0; page < UNUSED_CHECK_PAGES; page++) {
    const found = await searchEngine(userId, {
      filters: { item_tags: [tagId] },
      limit: 100,
      cursor,
    });
    if (found.items.length > 0) return { deleted: false };
    cursor = found.next_cursor ?? undefined;
    if (!cursor) break;
  }
  if (cursor) return { deleted: false };
  await deleteTag(subject, tagId);
  await prisma.engineTagChange.deleteMany({
    where: { personId: subject.personId, tagId },
  });
  return { deleted: true };
}

const MAX_USES = 10_000;
const UNUSED_CHECK_PAGES = 20;

async function taggedItems(userId: string, tagId: string) {
  const uses: TagUseRef[] = [];
  let cursor: string | undefined;
  do {
    const page = await searchEngine(userId, {
      filters: { item_tags: [tagId] },
      limit: 500,
      cursor,
    });
    for (const i of page.items) {
      // An email is tagged by its conversation, as a press does, so that a
      // removal that comes later is the same row.
      const thread = i.container?.thread ?? i.links?.provider_thread_id;
      if (i.kind === "email" && thread)
        uses.push({
          connectionId: i.connection_id,
          refKind: "thread",
          ref: thread,
        });
      else
        uses.push({
          connectionId: i.connection_id,
          refKind: "item",
          ref: i.item_id,
        });
    }
    cursor = page.next_cursor ?? undefined;
  } while (cursor && uses.length < MAX_USES);
  return {
    uses: uses.slice(0, MAX_USES),
    more: !!cursor || uses.length > MAX_USES,
  };
}

// The engine may have deleted the tag and lost the answer: then it is gone and
// the person still gets the Undo.
async function deleteTagUnlessGone(
  subject: Parameters<typeof deleteTag>[0],
  tagId: string,
) {
  try {
    await deleteTag(subject, tagId);
  } catch (error) {
    const stillThere = await listTags(subject)
      .then((l) => l.tags.some((t) => t.id === tagId))
      .catch(() => true);
    if (stillThere) throw error;
  }
}

// Gives up waiting for `work` after a while; the work itself goes on.
async function within<T>(ms: number, work: Promise<T>): Promise<T | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), ms);
  });
  try {
    return await Promise.race([work.catch(() => null), late]);
  } finally {
    clearTimeout(timer);
  }
}

function chunks<T>(list: T[]): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < list.length; i += DECISION_PART_SIZE)
    out.push(list.slice(i, i + DECISION_PART_SIZE));
  return out;
}

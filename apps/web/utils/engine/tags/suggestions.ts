import prisma from "@/utils/prisma";
import {
  decideTagSuggestion,
  itemSuggestions,
  listSubjects,
  refuseProjectSuggestion,
  undoDecision,
} from "@/utils/engine/client";
import { getEngineConfig, requireEngineConfig } from "@/utils/engine/config";
import { SafeError } from "@/utils/error";
import { keepLiveItems, searchEngine } from "@/utils/engine/search";
import { placeKey, type TagPlace } from "@/utils/engine/tags/place-types";
import { resolvePlaces, type TagTarget } from "@/utils/engine/tags/places";
import type { EngineClaimSubject } from "@/utils/engine/claim";
import { readPlaceTags } from "@/utils/engine/tags/read";
import type {
  EngineSource,
  ItemSuggestion,
  TagKind,
} from "@/utils/engine/types";
import { addableSources } from "@/utils/projects/sources";

// All calls of one request share this one limit.
const REQUEST_LIMIT_MS = 8000;
const EMAIL_ROWS = 20;
const MAX_SHOWN = 2;
const DECISION_MS = 5000;
const REFUSE_LIMIT_MS = 30_000;
const REFUSE_GROUP = 10;
const THREAD_PAGE = 100;
const THREAD_EMAILS_MAX = 500;
const NOT_FOUND = "This was not found.";

export type PlaceSuggestion =
  | { kind: "tag"; id: string; name: string; tagKind: TagKind }
  | { kind: "project"; id: string; name: string; people: number };

type Candidate = { item: ItemSuggestion["item"]; source: EngineSource };

// A tag or a project the engine thinks fits an open email or a file. Item and
// connection ids stay here: the browser gets only what it shows and the ids of
// the tag or the project.
export async function readPlaceSuggestions(
  userId: string,
  place: TagPlace,
): Promise<PlaceSuggestion[]> {
  if (!getEngineConfig() || place.kind === "conversation") return [];
  const signal = AbortSignal.timeout(REQUEST_LIMIT_MS);
  const found = await untilStopped(
    goodSuggestions(userId, place, signal),
    signal,
  );
  return (found?.good ?? []).slice(0, MAX_SHOWN).map((g) => g.shown);
}

// Yes and No both act on the whole place (the conversation, or the file): the
// same items and threads, so a refused suggestion can't come back through
// another item of the place. Both answer with the decision's id, which is what
// Undo uses; Undo takes back exactly this decision.
export async function decideSuggestedTag({
  userId,
  place,
  tagId,
  action,
}: {
  userId: string;
  place: TagPlace;
  tagId: string;
  action: "accept" | "refuse";
}) {
  requireEngineConfig();
  if (place.kind === "conversation") throw new SafeError(NOT_FOUND);
  if (action === "refuse") {
    const found = await findSuggestedItem(userId, place, {
      kind: "tag",
      id: tagId,
    });
    if (!found) throw new SafeError(NOT_FOUND);
  }
  const resolved = await resolvePlaces(userId, [place]);
  const targets = resolved?.targets.get(placeKey(place)) ?? [];
  if (!resolved || targets.length === 0) throw new SafeError(NOT_FOUND);
  const items = targets
    .filter((t) => t.refKind === "item")
    .map((t) => ({ connection_id: t.connectionId, item_id: t.ref }));
  const threads = targets
    .filter((t) => t.refKind === "thread")
    .map((t) => ({ connection_id: t.connectionId, thread: t.ref }));
  const answer = await decideTagSuggestion(
    resolved.subject,
    tagId,
    action,
    { ...(items.length && { items }), ...(threads.length && { threads }) },
    DECISION_MS,
  );
  return { decisionId: answer.decision.id };
}

// "No" to a suggested project, for the whole place like "No" to a tag: every
// email of a conversation (read on by cursor, up to a limit) or the file's
// items. The engine's call takes one item, so one call per item, in groups
// side by side. The answer lists the decisions' ids; Undo takes back exactly
// these. `complete` is false when a call failed or a limit ended the work.
export async function refuseSuggestedProject({
  userId,
  place,
  projectId,
}: {
  userId: string;
  place: TagPlace;
  projectId: string;
}) {
  requireEngineConfig();
  const found = await findSuggestedItem(userId, place, {
    kind: "project",
    id: projectId,
  });
  if (!found) throw new SafeError(NOT_FOUND);
  const deadline = Date.now() + REFUSE_LIMIT_MS;
  const read =
    place.kind === "file"
      ? { items: found.items, complete: true }
      : await readThread(userId, place, found, deadline);

  const decisionIds: string[] = [];
  let complete = read.complete;
  let failure: unknown;
  for (let at = 0; at < read.items.length; at += REFUSE_GROUP) {
    if (at > 0 && Date.now() > deadline) {
      complete = false;
      break;
    }
    const answers = await Promise.allSettled(
      read.items
        .slice(at, at + REFUSE_GROUP)
        .map((item) =>
          refuseProjectSuggestion(
            found.subject,
            { kind: "project", action: "refuse", item, project_id: projectId },
            DECISION_MS,
          ),
        ),
    );
    for (const answer of answers) {
      if (answer.status === "fulfilled") {
        decisionIds.push(answer.value.decision.id);
        continue;
      }
      complete = false;
      failure ??= answer.reason;
    }
  }
  // A refusal that was saved can be undone, so its id is kept even when
  // another item's call failed; only when none was saved does it fail.
  if (!decisionIds.length) throw failure ?? new SafeError(NOT_FOUND);
  return { decisionIds, complete };
}

// Takes back decisions of the signed-in person by their ids, in groups side by
// side, for as long as refusing may take. `complete` is false when some were
// not undone; `left` holds their ids. It fails only when none could.
export async function undoSuggestionDecisions(
  subject: EngineClaimSubject,
  decisionIds: string[],
) {
  const deadline = Date.now() + REFUSE_LIMIT_MS;
  const left: string[] = [];
  let undone = 0;
  let failure: unknown;
  for (let at = 0; at < decisionIds.length; at += REFUSE_GROUP) {
    if (at > 0 && Date.now() > deadline) {
      left.push(...decisionIds.slice(at));
      break;
    }
    const group = decisionIds.slice(at, at + REFUSE_GROUP);
    const answers = await Promise.allSettled(
      group.map((id) => undoDecision(subject, id)),
    );
    answers.forEach((answer, i) => {
      if (answer.status === "fulfilled") undone++;
      else {
        failure ??= answer.reason;
        left.push(group[i]);
      }
    });
  }
  if (!undone) throw failure ?? new SafeError(NOT_FOUND);
  return { complete: left.length === 0, left };
}

// The emails of the place's conversation on its own connection, read page by
// page. The email the suggestion names always comes first.
async function readThread(
  userId: string,
  place: TagPlace,
  found: NonNullable<Awaited<ReturnType<typeof findSuggestedItem>>>,
  deadline: number,
) {
  const items = new Map([[itemKey(found.item), found.item]]);
  const resolved = await resolvePlaces(userId, [place]);
  const target = resolved?.targets
    .get(placeKey(place))
    ?.find((t) => t.refKind === "thread");
  if (!target) return { items: [...items.values()], complete: false };
  let cursor: string | undefined;
  let cut = false;
  try {
    while (items.size < THREAD_EMAILS_MAX && Date.now() < deadline) {
      const page = await searchEngine(userId, {
        filters: { thread: target.ref, kinds: ["email"] },
        limit: THREAD_PAGE,
        ...(cursor && { cursor }),
      });
      for (const i of page.items) {
        if (i.connection_id !== target.connectionId) continue;
        if (items.size >= THREAD_EMAILS_MAX) {
          cut = true;
          break;
        }
        const item = { connection_id: i.connection_id, item_id: i.item_id };
        items.set(itemKey(item), item);
      }
      if (!page.next_cursor)
        return { items: [...items.values()], complete: !cut };
      cursor = page.next_cursor;
    }
  } catch {
    return { items: [...items.values()], complete: false };
  }
  return { items: [...items.values()], complete: false };
}

function itemKey(item: { connection_id: string; item_id: string }) {
  return `${item.connection_id}|${item.item_id}`;
}

// The engine's suggestion for this tag or project, worked out again with the
// same filters as the chips: the item it names is the one a "No" is about, and
// one left out of the chip does not count. Null when it is not shown.
export async function findSuggestedItem(
  userId: string,
  place: TagPlace,
  wanted: { kind: "tag" | "project"; id: string },
) {
  if (!getEngineConfig() || place.kind === "conversation") return null;
  const signal = AbortSignal.timeout(REQUEST_LIMIT_MS);
  const found = await untilStopped(
    goodSuggestions(userId, place, signal),
    signal,
  );
  const hit = found?.good.find(
    (g) => g.shown.kind === wanted.kind && g.shown.id === wanted.id,
  );
  return found && hit
    ? { subject: found.subject, item: hit.item, items: found.items }
    : null;
}

async function goodSuggestions(
  userId: string,
  place: Exclude<TagPlace, { kind: "conversation" }>,
  signal: AbortSignal,
) {
  const loaded = await loadSuggestions(userId, place, signal);
  if (!loaded) return null;
  return {
    subject: loaded.subject,
    good: await stillGood(userId, place, loaded, signal),
    items: [...loaded.known.values()].map((c) => c.item),
  };
}

// What the engine suggests for the place's items, strongest first.
async function loadSuggestions(
  userId: string,
  place: Exclude<TagPlace, { kind: "conversation" }>,
  signal: AbortSignal,
) {
  const resolved = await resolvePlaces(userId, [place]);
  if (!resolved) return null;
  const { subject, targets } = resolved;
  const candidates = await candidatesOf(
    userId,
    place,
    subject.personId,
    targets.get(placeKey(place)) ?? [],
    signal,
  );
  // No item, no further call.
  if (candidates.length === 0) return null;
  const answer = await itemSuggestions(
    subject,
    candidates.map((c) => c.item),
    { signal },
  );
  const known = new Map(
    candidates.map((c) => [`${c.item.connection_id}|${c.item.item_id}`, c]),
  );
  const own = answer.suggestions
    .filter((s) => known.has(`${s.item.connection_id}|${s.item.item_id}`))
    .sort((a, b) => b.strength - a.strength);
  return own.length ? { subject, own, known } : null;
}

// The suggestions that are still good: what the place has or waits for, a
// project that is archived, hidden, not addable or already holds the item, are
// left out; each tag and project once.
async function stillGood(
  userId: string,
  place: Exclude<TagPlace, { kind: "conversation" }>,
  {
    subject,
    own,
    known,
  }: NonNullable<Awaited<ReturnType<typeof loadSuggestions>>>,
  signal: AbortSignal,
): Promise<{ shown: PlaceSuggestion; item: ItemSuggestion["item"] }[]> {
  const hasTags = own.some((s) => s.kind === "tag");
  const hasProjects = own.some((s) => s.kind === "project");
  const placeTags = hasTags
    ? await untilStopped(readPlaceTags(userId, [place]), signal)
    : null;
  const tagsKnown = Boolean(placeTags?.enabled && !placeTags.stale);
  const taken = new Set([
    ...(placeTags?.tags[placeKey(place)] ?? []).map((t) => t.id),
    ...Object.keys(placeTags?.waiting[placeKey(place)] ?? {}),
  ]);
  const projects = hasProjects
    ? await openProjects(
        subject,
        own.flatMap((s) => (s.kind === "project" ? [s.project_id] : [])),
        signal,
      )
    : new Map<string, string>();
  const addable = new Set<EngineSource>(addableSources());

  const seen = new Set<string>();
  const kept: { shown: PlaceSuggestion; item: ItemSuggestion["item"] }[] = [];
  for (const s of own) {
    const id = s.kind === "tag" ? s.tag_id : s.project_id;
    const key = `${s.kind}|${id}`;
    if (seen.has(key)) continue;
    if (s.kind === "tag") {
      // What the place has is not known when the engine did not answer.
      if (!tagsKnown || taken.has(id)) continue;
      seen.add(key);
      kept.push({
        shown: { kind: "tag", id, name: s.name, tagKind: s.tag_kind },
        item: s.item,
      });
      continue;
    }
    const name = projects.get(id);
    const source = known.get(
      `${s.item.connection_id}|${s.item.item_id}`,
    )?.source;
    if (name === undefined || !source || !addable.has(source)) continue;
    // A file may be reached through several links: any copy in the project counts.
    const items =
      place.kind === "file" ? [...known.values()].map((c) => c.item) : [s.item];
    const inside = await prisma.projectItem.findFirst({
      where: {
        projectId: id,
        hiddenAt: null,
        OR: items.map((i) => ({
          connectionId: i.connection_id,
          itemId: i.item_id,
        })),
      },
      select: { id: true },
    });
    if (inside) continue;
    seen.add(key);
    kept.push({
      shown: { kind: "project", id, name, people: s.members_count },
      item: s.item,
    });
  }
  return kept;
}

async function candidatesOf(
  userId: string,
  place: Exclude<TagPlace, { kind: "conversation" }>,
  personId: string,
  targets: TagTarget[],
  signal: AbortSignal,
): Promise<Candidate[]> {
  if (place.kind === "file") {
    const files = targets.filter((t) => t.refKind === "item");
    const { keptItems } = await keepLiveItems(
      userId,
      personId,
      files.map((t) => ({
        item_id: t.ref,
        kind: "file",
        source: t.source,
        connection_id: t.connectionId,
      })),
    );
    return keptItems.map((i) => ({
      item: { connection_id: i.connection_id, item_id: i.item_id },
      source: i.source,
    }));
  }
  const target = targets.find((t) => t.refKind === "thread");
  if (!target) return [];
  const result = await searchEngine(
    userId,
    { filters: { thread: target.ref, kinds: ["email"] }, limit: EMAIL_ROWS },
    { signal },
  );
  return result.items
    .filter((i) => i.connection_id === target.connectionId)
    .map((i) => ({
      item: { connection_id: i.connection_id, item_id: i.item_id },
      source: i.source,
    }));
}

// Project id to name, for the projects the person is in that are neither
// archived nor hidden.
async function openProjects(
  subject: EngineClaimSubject,
  ids: string[],
  signal: AbortSignal,
) {
  const { subjects } = await listSubjects(subject, { signal });
  const wanted = subjects.filter((s) => ids.includes(s.id) && !s.archived);
  const hidden = await prisma.projectHidden.findMany({
    where: { projectId: { in: wanted.map((s) => s.id) } },
    select: { projectId: true },
  });
  const gone = new Set(hidden.map((h) => h.projectId));
  return new Map(
    wanted.filter((s) => !gone.has(s.id)).map((s) => [s.id, s.name]),
  );
}

// Gives up with the request's limit; the work itself goes on.
function untilStopped<T>(work: Promise<T>, signal: AbortSignal) {
  return new Promise<T>((resolve, reject) => {
    if (signal.aborted) return reject(signal.reason);
    signal.addEventListener("abort", () => reject(signal.reason), {
      once: true,
    });
    work.then(resolve, reject);
  });
}

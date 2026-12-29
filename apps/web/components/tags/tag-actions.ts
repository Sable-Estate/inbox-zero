"use client";

import type { ScopedMutator } from "swr";
import { toastError, toastUndo } from "@/components/Toast";
import {
  refreshAllTags,
  confirmPlaceChange,
  setPlaceTagsLocally,
  type PlaceTagsValue,
} from "@/components/tags/use-tags";
import {
  createTagAction,
  deleteTagAction,
  deleteTagIfUnusedAction,
  renameTagAction,
  restoreDeletedTagAction,
  restoreTagStatesAction,
  setTagAction,
} from "@/utils/actions/engine-tags";
import { placeKey, type TagPlace } from "@/utils/engine/tags/place-types";
import { PARTLY_CHANGED_MESSAGE } from "@/utils/engine/tags/partly-changed";
import { getActionErrorMessage } from "@/utils/error";
import type { TagKind, TagUse } from "@/utils/engine/types";

// The words of the toasts, in the person's language (see useTagContext).
export type TagText = {
  added: string;
  removed: string;
  madeAndAdded: string;
  accepted: string;
  refused: string;
  deleted: string;
  deletedPartly: string;
  failed: string;
  partlyChanged: string;
  cantUndo: string;
};

export type TagContext = { text: TagText; mutate: ScopedMutator };

type Result =
  | { serverError?: string; validationErrors?: unknown; data?: unknown }
  | undefined;

// One action holds up to this many places; a larger press is made in parts.
const PLACES_PER_CALL = 500;

type Before = NonNullable<
  Awaited<ReturnType<typeof setTagAction>>
>["data"] extends infer D
  ? D extends { before: infer B }
    ? B
    : never
  : never;

// The chip changes with the press: the cached tags of each place are changed
// first, the server action follows, and a failure reads the places again.
export async function pressTag({
  ctx,
  places,
  current,
  tag,
  state,
}: {
  ctx: TagContext;
  places: TagPlace[];
  current: Map<string, PlaceTagsValue | undefined>;
  tag: { id: string; name: string; kind: TagKind };
  state: "on" | "off";
}) {
  await changeLocally(ctx, places, current, tag, state);
  const before: Before = [];
  let settled = true;
  for (let i = 0; i < places.length; i += PLACES_PER_CALL) {
    const result = await attempt(() =>
      setTagAction({
        places: places.slice(i, i + PLACES_PER_CALL),
        tagId: tag.id,
        state,
      }),
    );
    if (!result?.data) {
      await failed(ctx, result, places);
      // What went through can still be undone.
      if (before.length) offerUndo(ctx, state, before);
      return;
    }
    before.push(...result.data.before);
    settled &&= result.data.settled;
  }
  if (settled)
    for (const place of places) confirmPlaceChange(place, tag, state);
  offerUndo(ctx, state, before);
  await refreshAllTags(ctx.mutate, places);
}

// An unknown name: one press makes the tag and puts it on.
export async function pressNewTag({
  ctx,
  places,
  current,
  name,
  kind,
}: {
  ctx: TagContext;
  places: TagPlace[];
  current: Map<string, PlaceTagsValue | undefined>;
  name: string;
  kind: TagKind;
}) {
  await changeLocally(
    ctx,
    places,
    current,
    { id: undefined, name, kind },
    "on",
  );
  const first = places.slice(0, PLACES_PER_CALL);
  const result = await attempt(() =>
    createTagAction({ name, kind, places: first }),
  );
  if (!result?.data) return await failed(ctx, result, places);
  const { tag, created, before } = result.data;
  const all: Before = [...before];
  let settled = result.data.settled;
  for (let i = PLACES_PER_CALL; i < places.length; i += PLACES_PER_CALL) {
    const more = await attempt(() =>
      setTagAction({
        places: places.slice(i, i + PLACES_PER_CALL),
        tagId: tag.id,
        state: "on",
      }),
    );
    if (!more?.data) {
      await failed(ctx, more, places);
      // What went through can still be undone, and the tag taken away again.
      offerNewTagUndo(ctx, all, tag.id, created);
      return;
    }
    all.push(...more.data.before);
    settled &&= more.data.settled;
  }
  if (settled) for (const place of places) confirmPlaceChange(place, tag, "on");
  offerNewTagUndo(ctx, all, tag.id, created);
  await refreshAllTags(ctx.mutate, places);
  return tag;
}

export async function acceptOrRefuse({
  ctx,
  place,
  current,
  tag,
  state,
}: {
  ctx: TagContext;
  place: TagPlace;
  // What the place shows now, so that the chip changes with the press.
  current?: PlaceTagsValue;
  tag: TagUse;
  state: "on" | "off";
}) {
  const tagId = tag.id;
  if (!tagId) return;
  if (current)
    await setPlaceTagsLocally(ctx.mutate, place, {
      ...current,
      tags:
        state === "on"
          ? current.tags.map((t) =>
              t.id === tagId ? { ...t, suggested: undefined } : t,
            )
          : current.tags.filter((t) => t.id !== tagId),
    });
  const result = await attempt(() =>
    setTagAction({
      places: [place],
      tagId,
      state,
    }),
  );
  if (!result?.data) return await failed(ctx, result, [place]);
  const before = result.data.before;
  if (result.data.settled)
    confirmPlaceChange(place, { ...tag, id: tagId }, state);
  toastUndo({
    message: state === "on" ? ctx.text.accepted : ctx.text.refused,
    onUndo: () => undo(ctx, before),
  });
  await refreshAllTags(ctx.mutate, [place]);
}

export async function renameTag(ctx: TagContext, tagId: string, name: string) {
  const result = await attempt(() => renameTagAction({ tagId, name }));
  if (!result?.data) {
    await failed(ctx, result);
    return false;
  }
  await refreshAllTags(ctx.mutate, "all");
  return true;
}

export async function deleteTag(ctx: TagContext, tagId: string) {
  const result = await attempt(() => deleteTagAction({ tagId }));
  if (!result?.data) return await failed(ctx, result);
  const { tag, uses, truncated } = result.data;
  offerDeleteUndo(ctx, { tag, uses, truncated });
  await refreshAllTags(ctx.mutate, "all");
}

type DeletedTag = {
  tag: { name: string; kind: TagKind };
  uses: Parameters<typeof restoreDeletedTagAction>[0]["uses"];
  truncated: boolean;
};

// A failed Undo offers itself again with the same uses: they are held nowhere
// else.
function offerDeleteUndo(ctx: TagContext, deleted: DeletedTag) {
  toastUndo({
    message: deleted.truncated ? ctx.text.deletedPartly : ctx.text.deleted,
    onUndo: async () => {
      const undone = await attempt(() =>
        restoreDeletedTagAction({
          name: deleted.tag.name,
          kind: deleted.tag.kind,
          uses: deleted.uses,
        }),
      );
      if (!undone?.data) {
        offerDeleteUndo(ctx, deleted);
        await failed(ctx, undone);
        return;
      }
      await refreshAllTags(ctx.mutate, "all");
    },
  });
}

function offerNewTagUndo(
  ctx: TagContext,
  all: Before,
  tagId: string,
  created: boolean,
) {
  toastUndo({
    message: ctx.text.madeAndAdded,
    onUndo: async () => {
      await undo(ctx, all);
      // Also deleted when nothing else has it.
      if (created) await attempt(() => deleteTagIfUnusedAction({ tagId }));
      await refreshAllTags(ctx.mutate, "all");
    },
  });
}

function offerUndo(ctx: TagContext, state: "on" | "off", before: Before) {
  toastUndo({
    message: state === "on" ? ctx.text.added : ctx.text.removed,
    onUndo: () => undo(ctx, before),
  });
}

async function undo(ctx: TagContext, before: Before) {
  let cantUndo = false;
  for (let i = 0; i < before.length; i += PLACES_PER_CALL) {
    const undone = await attempt(() =>
      restoreTagStatesAction({
        entries: before.slice(i, i + PLACES_PER_CALL),
      }),
    );
    if (!undone?.data) {
      if (cantUndo) toastError({ description: ctx.text.cantUndo });
      // What is not put back yet stays on offer: nothing else holds it.
      toastUndo({
        message: ctx.text.failed,
        onUndo: () => undo(ctx, before.slice(i)),
      });
      return await failed(
        ctx,
        undone,
        before.map((entry) => entry.place),
      );
    }
    // Said once and not offered again: it cannot be done any more.
    if (undone.data.outdated) cantUndo = true;
    // What the engine has again is what a stale read falls back to; an entry
    // whose state was not known leaves it alone.
    if (undone.data.settled)
      for (const entry of before.slice(i, i + PLACES_PER_CALL))
        if (entry.state !== "unknown")
          confirmPlaceChange(entry.place, { id: entry.tagId }, entry.state);
  }
  if (cantUndo) toastError({ description: ctx.text.cantUndo });
  await refreshAllTags(
    ctx.mutate,
    before.map((entry) => entry.place),
  );
}

// The place keeps its other tags; a place whose tags are not known yet is
// left to the read that follows.
async function changeLocally(
  ctx: TagContext,
  places: TagPlace[],
  current: Map<string, PlaceTagsValue | undefined>,
  tag: { id?: string; name: string; kind: TagKind },
  state: "on" | "off",
) {
  await Promise.all(
    places.map((place) => {
      const value = current.get(placeKey(place));
      if (!value) return null;
      const others = value.tags.filter((t) =>
        tag.id ? t.id !== tag.id : t.name !== tag.name,
      );
      return setPlaceTagsLocally(ctx.mutate, place, {
        ...value,
        tags: state === "on" ? [...others, { ...tag }] : others,
      });
    }),
  );
}

// A press that partly went through changed some places: their suggestions are
// read again with everything else.
async function failed(
  ctx: TagContext,
  result: Result,
  suggestionsOf: TagPlace[] | "all" = [],
) {
  toastError({
    description:
      result?.serverError === PARTLY_CHANGED_MESSAGE
        ? ctx.text.partlyChanged
        : getActionErrorMessage(
            {
              serverError: result?.serverError,
              validationErrors: result?.validationErrors as never,
            },
            ctx.text.failed,
          ),
  });
  await refreshAllTags(ctx.mutate, suggestionsOf);
}

// A call that never reached the server (offline) is a failed press like any
// other: the caller shows the error and reads the places again.
async function attempt<T>(call: () => Promise<T>): Promise<T | undefined> {
  try {
    return await call();
  } catch {
    return;
  }
}

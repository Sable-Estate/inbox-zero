"use client";

import { mutate } from "swr";
import { toastError, toastUndo } from "@/components/Toast";
import {
  refreshPlaceTags,
  refreshTagMenu,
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
import type { TagPlace } from "@/utils/engine/tags/place-types";
import { getActionErrorMessage } from "@/utils/error";
import type { TagKind, TagUse } from "@/utils/engine/types";

// The words of the toasts, in the person's language (see useTagText).
export type TagText = {
  added: string;
  removed: string;
  madeAndAdded: string;
  accepted: string;
  refused: string;
  deleted: string;
  failed: string;
};

type Result =
  | { serverError?: string; validationErrors?: unknown; data?: unknown }
  | undefined;

// The chip changes with the press: the cached tags of each place are changed
// first, the server action follows, and a failure puts the cache right again.
export async function pressTag({
  text,
  places,
  current,
  tag,
  state,
}: {
  text: TagText;
  places: TagPlace[];
  current: Map<string, PlaceTagsValue | undefined>;
  tag: { id: string; name: string; kind: TagKind };
  state: "on" | "off";
}) {
  await changeLocally(places, current, tag, state);
  const result = await setTagAction({ places, tagId: tag.id, state });
  if (!result?.data) return await failed(result, places, text);
  const before = result.data.before;
  toastUndo({
    message: state === "on" ? text.added : text.removed,
    onUndo: async () => {
      if (!before) return;
      const undone = await restoreTagStatesAction({ entries: before });
      if (!undone?.data) return await failed(undone, places, text);
      await refreshPlaceTags(places);
    },
  });
  await refreshPlaceTags(places);
}

// An unknown name: one press makes the tag and puts it on.
export async function pressNewTag({
  text,
  places,
  current,
  name,
  kind,
}: {
  text: TagText;
  places: TagPlace[];
  current: Map<string, PlaceTagsValue | undefined>;
  name: string;
  kind: TagKind;
}) {
  await changeLocally(places, current, { id: undefined, name, kind }, "on");
  const result = await createTagAction({ name, kind, places });
  if (!result?.data) return await failed(result, places, text);
  const { tag, created, before } = result.data;
  toastUndo({
    message: text.madeAndAdded,
    onUndo: async () => {
      const undone = await restoreTagStatesAction({ entries: before });
      if (!undone?.data) return await failed(undone, places, text);
      // Also deleted when nothing else has it.
      if (created) await deleteTagIfUnusedAction({ tagId: tag.id });
      await Promise.all([refreshPlaceTags(places), refreshTagMenu()]);
    },
  });
  await Promise.all([refreshPlaceTags(places), refreshTagMenu()]);
  return tag;
}

export async function acceptOrRefuse({
  text,
  place,
  tag,
  state,
}: {
  text: TagText;
  place: TagPlace;
  tag: TagUse;
  state: "on" | "off";
}) {
  if (!tag.id) return;
  const result = await setTagAction({
    places: [place],
    tagId: tag.id,
    state,
  });
  if (!result?.data) return await failed(result, [place], text);
  const before = result.data.before;
  toastUndo({
    message: state === "on" ? text.accepted : text.refused,
    onUndo: async () => {
      if (!before) return;
      await restoreTagStatesAction({ entries: before });
      await refreshPlaceTags([place]);
    },
  });
  await refreshPlaceTags([place]);
}

export async function renameTag(text: TagText, tagId: string, name: string) {
  const result = await renameTagAction({ tagId, name });
  if (!result?.data) {
    toastError({ description: errorText(result, text) });
    return false;
  }
  await refreshEverything();
  return true;
}

export async function deleteTag(text: TagText, tagId: string) {
  const result = await deleteTagAction({ tagId });
  if (!result?.data) {
    toastError({ description: errorText(result, text) });
    return;
  }
  const { tag, uses } = result.data;
  toastUndo({
    message: text.deleted,
    onUndo: async () => {
      const undone = await restoreDeletedTagAction({
        name: tag.name,
        kind: tag.kind,
        uses,
      });
      if (!undone?.data) toastError({ description: errorText(undone, text) });
      await refreshEverything();
    },
  });
  await refreshEverything();
}

function refreshEverything() {
  return Promise.all([
    refreshTagMenu(),
    mutate((key) => typeof key === "string" && key.startsWith("engine-tags:")),
  ]);
}

async function changeLocally(
  places: TagPlace[],
  current: Map<string, PlaceTagsValue | undefined>,
  tag: { id?: string; name: string; kind: TagKind },
  state: "on" | "off",
) {
  await Promise.all(
    places.map((place) => {
      const value = current.get(keyOf(place)) ?? {
        tags: [],
        available: true,
      };
      const others = value.tags.filter((t) =>
        tag.id ? t.id !== tag.id : t.name !== tag.name,
      );
      return setPlaceTagsLocally(place, {
        ...value,
        tags: state === "on" ? [...others, { ...tag }] : others,
      });
    }),
  );
}

function keyOf(place: TagPlace) {
  return place.kind === "email"
    ? `email:${place.emailAccountId}:${place.threadId}`
    : `file:${place.fileId}`;
}

async function failed(result: Result, places: TagPlace[], text: TagText) {
  toastError({ description: errorText(result, text) });
  await refreshPlaceTags(places);
}

function errorText(result: Result, text: TagText) {
  return getActionErrorMessage(
    {
      serverError: result?.serverError,
      validationErrors: result?.validationErrors as never,
    },
    text.failed,
  );
}

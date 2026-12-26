"use client";

import { mutate } from "swr";
import { i18n } from "@lingui/core";
import { msg } from "@lingui/core/macro";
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

type Result = Awaited<ReturnType<typeof setTagAction>>;

// The chip changes with the press: the cached tags of each place are changed
// first, the server action follows, and a failure puts the cache right again.
export async function pressTag({
  places,
  current,
  tag,
  state,
}: {
  places: TagPlace[];
  current: Map<string, PlaceTagsValue | undefined>;
  tag: { id: string; name: string; kind: TagKind };
  state: "on" | "off";
}) {
  await changeLocally(places, current, tag, state);
  const result = await setTagAction({ places, tagId: tag.id, state });
  if (!isOk(result)) return await failed(result, places);
  const before = result.data?.before;
  toastUndo({
    message: state === "on" ? i18n._(msg`Tag added`) : i18n._(msg`Tag removed`),
    onUndo: async () => {
      if (!before) return;
      const undone = await restoreTagStatesAction({ entries: before });
      if (!isOk(undone)) return await failed(undone, places);
      await refreshPlaceTags(places);
    },
  });
  await refreshPlaceTags(places);
}

// An unknown name: one press makes the tag and puts it on.
export async function pressNewTag({
  places,
  current,
  name,
  kind,
}: {
  places: TagPlace[];
  current: Map<string, PlaceTagsValue | undefined>;
  name: string;
  kind: TagKind;
}) {
  await changeLocally(places, current, { id: undefined, name, kind }, "on");
  const result = await createTagAction({ name, kind, places });
  if (!isOk(result) || !result.data) return await failed(result, places);
  const { tag, created, before } = result.data;
  toastUndo({
    message: i18n._(msg`Tag made and added`),
    onUndo: async () => {
      const undone = await restoreTagStatesAction({ entries: before });
      if (!isOk(undone)) return await failed(undone, places);
      // Also deleted when nothing else has it.
      if (created) await deleteTagIfUnusedAction({ tagId: tag.id });
      await Promise.all([refreshPlaceTags(places), refreshTagMenu()]);
    },
  });
  await Promise.all([refreshPlaceTags(places), refreshTagMenu()]);
  return tag;
}

export async function acceptOrRefuse({
  place,
  tag,
  state,
}: {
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
  if (!isOk(result)) return await failed(result, [place]);
  const before = result.data?.before;
  toastUndo({
    message:
      state === "on"
        ? i18n._(msg`Suggestion accepted`)
        : i18n._(msg`Suggestion refused`),
    onUndo: async () => {
      if (!before) return;
      await restoreTagStatesAction({ entries: before });
      await refreshPlaceTags([place]);
    },
  });
  await refreshPlaceTags([place]);
}

export async function renameTag(tagId: string, name: string) {
  const result = await renameTagAction({ tagId, name });
  if (!isOk(result)) {
    toastError({ description: errorText(result) });
    return false;
  }
  await refreshEverything();
  return true;
}

export async function deleteTag(tagId: string) {
  const result = await deleteTagAction({ tagId });
  if (!isOk(result) || !result.data) {
    toastError({ description: errorText(result) });
    return;
  }
  const { tag, uses } = result.data;
  toastUndo({
    message: i18n._(msg`Tag deleted`),
    onUndo: async () => {
      const undone = await restoreDeletedTagAction({
        name: tag.name,
        kind: tag.kind,
        uses,
      });
      if (!isOk(undone)) toastError({ description: errorText(undone) });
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

function isOk(result: Result | undefined): result is NonNullable<Result> {
  return !!result && !result.serverError && !result.validationErrors;
}

async function failed(result: Result | undefined, places: TagPlace[]) {
  toastError({ description: errorText(result) });
  await refreshPlaceTags(places);
}

function errorText(result: Result | undefined) {
  return getActionErrorMessage(
    {
      serverError: result?.serverError,
      validationErrors: result?.validationErrors,
    },
    i18n._(msg`Couldn't change tags. Try again.`),
  );
}

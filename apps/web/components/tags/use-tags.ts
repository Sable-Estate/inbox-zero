"use client";

import { useSyncExternalStore } from "react";
import useSWR, { type ScopedMutator, useSWRConfig } from "swr";
import type { GetEngineTagsResponse } from "@/app/api/engine/tags/route";
import type { GetEngineTagReadResponse } from "@/app/api/engine/tags/read/route";
import { placeKey, type TagPlace } from "@/utils/engine/tags/place-types";
import type { TagKind, TagUse } from "@/utils/engine/types";

const GROUP = 20;
const GROUP_DELAY_MS = 20;

export type PlaceTagsValue = {
  tags: TagUse[];
  available: boolean;
  stale?: boolean;
  waiting?: Record<string, "on" | "suggested" | "off">;
};

const MENU_KEY = "/api/engine/tags";
const PLACE_PREFIX = "engine-tags:";
const SUGGESTIONS_PREFIX = "/api/engine/tags/suggestions";
// A list that holds the tags of its rows itself listens for this.
export const TAGS_CHANGED_EVENT = "raven:tags-changed";

// What was last known to be right: an engine that does not answer must not
// empty the tags the page already holds.
let lastMenuTags: GetEngineTagsResponse["tags"] = [];
const lastPlaceValues = new Map<string, PlaceTagsValue>();

export function useTagMenu() {
  const {
    data,
    error,
    mutate: refresh,
  } = useSWR<GetEngineTagsResponse>(MENU_KEY, { revalidateOnFocus: false });
  if (data && !data.stale) lastMenuTags = data.tags;
  return {
    // False until the answer has come: nothing is decided before.
    loaded: data !== undefined || error !== undefined,
    enabled: data?.enabled === true,
    stale: data?.stale === true,
    tags: data?.stale ? lastMenuTags : (data?.tags ?? []),
    mailAfter: data?.mailAfter ?? {},
    error,
    refresh,
  };
}

// Emails ask for their tags in groups of up to 20 rows; the list never waits.
// The names of tags that wait to be sent come from the tags already held.
export function usePlaceTags(place: TagPlace | null, enabled: boolean) {
  const menu = useTagMenu();
  const { data } = useSWR<PlaceTagsValue>(
    enabled && place ? tagKey(place) : null,
    () => (place ? loadPlace(place) : Promise.reject(new Error("no place"))),
    { revalidateOnFocus: false, shouldRetryOnError: false },
  );
  if (!data) return data;
  return { ...data, tags: withNames(data.tags, menu.tags) };
}

export function withNames(
  tags: TagUse[],
  menu: { id: string; name: string }[],
) {
  return tags.flatMap((tag) => {
    if (tag.name) return [tag];
    const name = menu.find((m) => m.id === tag.id)?.name;
    return name ? [{ ...tag, name }] : [];
  });
}

export function setPlaceTagsLocally(
  mutate: ScopedMutator,
  place: TagPlace,
  value: PlaceTagsValue,
) {
  // Not "last known" yet: a press nothing has confirmed must not be what a
  // stale answer falls back to (an Undo drops the waiting press).
  return mutate(tagKey(place), value, { revalidate: false });
}

// The engine has the press (nothing waits any more): it is what a stale answer
// falls back to from now on.
export function confirmPlaceChange(
  place: TagPlace,
  tag: { id: string; name?: string; kind?: TagKind },
  state: "on" | "suggested" | "off",
) {
  const key = placeKey(place);
  const last = lastPlaceValues.get(key) ?? { tags: [], available: true };
  const others = last.tags.filter((t) => t.id !== tag.id);
  const known = last.tags.find((t) => t.id === tag.id);
  lastPlaceValues.set(key, {
    ...last,
    stale: false,
    tags:
      state === "off"
        ? others
        : [
            ...others,
            {
              id: tag.id,
              name: tag.name ?? known?.name ?? "",
              kind: tag.kind ?? known?.kind ?? "topic",
              ...(state === "suggested" && { suggested: true }),
            },
          ],
  });
}

// Everything that shows a tag is read again: rows, the picker, the filter's
// emails, the menu, and the lists that hold their own rows. The suggestions
// are worked out again only for the places that changed ("all" for a change of
// a tag itself, such as its name): they are slow and no other place needs them.
export async function refreshAllTags(
  mutate: ScopedMutator,
  suggestionsOf: TagPlace[] | "all",
) {
  const changed =
    suggestionsOf === "all"
      ? null
      : new Set(suggestionsOf.map((place) => placeKey(place)));
  // The suggestions come when they come, and what shows a tag does not wait
  // for them; the chips of a place that changed stay hidden until they are in.
  if (changed) setRefreshing(changed, true);
  mutate((key) => isSuggestionsKey(key, changed))
    .catch(() => undefined)
    .finally(() => {
      if (changed) setRefreshing(changed, false);
    });
  await mutate(
    (key) =>
      typeof key === "string" &&
      !key.startsWith(SUGGESTIONS_PREFIX) &&
      (key.startsWith(PLACE_PREFIX) || key.startsWith(MENU_KEY)),
  );
  window.dispatchEvent(new Event(TAGS_CHANGED_EVENT));
}

const refreshing = new Map<string, number>();
const refreshingListeners = new Set<() => void>();

function setRefreshing(keys: Set<string>, on: boolean) {
  for (const key of keys) {
    const count = (refreshing.get(key) ?? 0) + (on ? 1 : -1);
    if (count > 0) refreshing.set(key, count);
    else refreshing.delete(key);
  }
  for (const listener of refreshingListeners) listener();
}

// True while the suggestions of this place, which just changed, are read again.
export function useSuggestionsRefreshing(place: TagPlace) {
  const key = placeKey(place);
  return useSyncExternalStore(
    (listener) => {
      refreshingListeners.add(listener);
      return () => refreshingListeners.delete(listener);
    },
    () => refreshing.has(key),
    () => false,
  );
}

export function suggestionsKey(place: TagPlace) {
  return `${SUGGESTIONS_PREFIX}?place=${encodeURIComponent(JSON.stringify(place))}`;
}

function isSuggestionsKey(key: unknown, changed: Set<string> | null) {
  if (typeof key !== "string" || !key.startsWith(SUGGESTIONS_PREFIX))
    return false;
  if (!changed) return true;
  try {
    const raw = new URL(key, "http://local").searchParams.get("place");
    return raw === null || changed.has(placeKey(JSON.parse(raw) as TagPlace));
  } catch {
    // A key that can't be read may be any place: work it out again.
    return true;
  }
}

export function useTagsMutate() {
  return useSWRConfig().mutate;
}

export function tagKey(place: TagPlace) {
  return `${PLACE_PREFIX}${placeKey(place)}`;
}

let pending: {
  place: TagPlace;
  resolve: (v: PlaceTagsValue) => void;
  reject: (e: unknown) => void;
}[] = [];
let scheduled = false;

function loadPlace(place: TagPlace) {
  return new Promise<PlaceTagsValue>((resolve, reject) => {
    pending.push({ place, resolve, reject });
    if (!scheduled) {
      scheduled = true;
      setTimeout(flush, GROUP_DELAY_MS);
    }
  });
}

function flush() {
  const batch = pending;
  pending = [];
  scheduled = false;
  for (let i = 0; i < batch.length; i += GROUP) {
    fetchGroup(batch.slice(i, i + GROUP));
  }
}

async function fetchGroup(group: typeof pending) {
  try {
    const values = await fetchPlaceValues(group.map((g) => g.place));
    for (const g of group) g.resolve(values[placeKey(g.place)]);
  } catch (error) {
    for (const g of group) g.reject(error);
  }
}

// The tags of places, as the page shows them. An engine that does not answer
// gives only what waits to be sent; it is laid over the tags the page already
// had, so nothing known disappears.
export async function fetchPlaceValues(places: TagPlace[]) {
  const body = await fetchTags(places);
  const values: Record<string, PlaceTagsValue> = {};
  for (const place of places) {
    const key = placeKey(place);
    const value: PlaceTagsValue = {
      tags: body.tags[key] ?? [],
      available: !body.unavailable.includes(key),
      stale: body.stale,
      waiting: body.waiting[key],
    };
    values[key] = settlePlaceValue(key, value);
  }
  return values;
}

// A stale answer (the engine did not answer) holds only what waits to be sent:
// it is laid over the last tags known to be right, so nothing known goes.
export function settlePlaceValue(
  key: string,
  value: PlaceTagsValue,
  // A row that settles while it renders only reads; an answer is remembered.
  { remember = true }: { remember?: boolean } = {},
) {
  const last = lastPlaceValues.get(key);
  if (value.stale && last) {
    const waitingIds = new Set(Object.keys(value.waiting ?? {}));
    return {
      ...value,
      tags: [
        ...last.tags.filter((t) => !t.id || !waitingIds.has(t.id)),
        ...value.tags.filter((t) => t.id && waitingIds.has(t.id)),
      ],
    };
  }
  if (!value.stale && remember) lastPlaceValues.set(key, value);
  return value;
}

export async function fetchTags(places: TagPlace[]) {
  const params = new URLSearchParams({ places: JSON.stringify(places) });
  const response = await fetch(`/api/engine/tags/read?${params}`);
  if (!response.ok) throw new Error("tags unavailable");
  return (await response.json()) as GetEngineTagReadResponse;
}

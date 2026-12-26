"use client";

import useSWR, { mutate } from "swr";
import type { GetEngineTagsResponse } from "@/app/api/engine/tags/route";
import type { GetEngineTagReadResponse } from "@/app/api/engine/tags/read/route";
import { placeKey, type TagPlace } from "@/utils/engine/tags/place-types";
import type { TagUse } from "@/utils/engine/types";

const GROUP = 20;
const GROUP_DELAY_MS = 20;

export type PlaceTagsValue = { tags: TagUse[]; available: boolean };

const MENU_KEY = "/api/engine/tags";

export function useTagMenu() {
  const {
    data,
    error,
    mutate: refresh,
  } = useSWR<GetEngineTagsResponse>(MENU_KEY, { revalidateOnFocus: false });
  return {
    // False until the answer has come: nothing is decided before.
    loaded: data !== undefined,
    enabled: data?.enabled === true,
    tags: data?.tags ?? [],
    mailAfter: data?.mailAfter ?? {},
    error,
    refresh,
  };
}

export function refreshTagMenu() {
  return mutate(MENU_KEY);
}

// Emails ask for their tags in groups of up to 20 rows; the list never waits.
export function usePlaceTags(place: TagPlace | null, enabled: boolean) {
  const { data } = useSWR<PlaceTagsValue>(
    enabled && place ? tagKey(place) : null,
    () => (place ? loadPlace(place) : Promise.reject(new Error("no place"))),
    { revalidateOnFocus: false, shouldRetryOnError: false },
  );
  return data;
}

export function setPlaceTagsLocally(place: TagPlace, value: PlaceTagsValue) {
  return mutate(tagKey(place), value, { revalidate: false });
}

export function refreshPlaceTags(places: TagPlace[]) {
  return Promise.all(places.map((p) => mutate(tagKey(p))));
}

export function tagKey(place: TagPlace) {
  return `engine-tags:${placeKey(place)}`;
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
    const params = new URLSearchParams({
      places: JSON.stringify(group.map((g) => g.place)),
    });
    const response = await fetch(`/api/engine/tags/read?${params}`);
    if (!response.ok) throw new Error("tags unavailable");
    const body = (await response.json()) as GetEngineTagReadResponse;
    for (const g of group) {
      const key = placeKey(g.place);
      g.resolve({
        tags: body.tags[key] ?? [],
        available: !body.unavailable.includes(key),
      });
    }
  } catch (error) {
    for (const g of group) g.reject(error);
  }
}

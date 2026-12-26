import { afterEach, describe, expect, it, vi } from "vitest";
import {
  confirmPlaceChange,
  fetchPlaceValues,
  setPlaceTagsLocally,
  withNames,
} from "@/components/tags/use-tags";
import type { TagPlace } from "@/utils/engine/tags/place-types";

const place: TagPlace = {
  kind: "email",
  emailAccountId: "stale-a",
  threadId: "stale-1",
};
const key = "email:stale-a:stale-1";

function answer(body: Record<string, unknown>) {
  vi.stubGlobal(
    "fetch",
    vi.fn().mockResolvedValue({ ok: true, json: async () => body }),
  );
}

afterEach(() => vi.unstubAllGlobals());

describe("tags of places when the engine does not answer", () => {
  it("keeps the tags the page already had and lays what waits over them", async () => {
    answer({
      enabled: true,
      stale: false,
      unavailable: [],
      waiting: {},
      tags: {
        [key]: [
          { id: "a", name: "Acme", kind: "company" },
          { id: "b", name: "Plan", kind: "project" },
        ],
      },
    });
    const good = await fetchPlaceValues([place]);
    expect(good[key].tags.map((t) => t.id)).toEqual(["a", "b"]);

    // The engine is down: only a waiting "on" of c and a waiting "off" of a.
    answer({
      enabled: true,
      stale: true,
      unavailable: [],
      waiting: { [key]: { a: "off", c: "on" } },
      tags: { [key]: [{ id: "c", name: "", kind: "topic" }] },
    });
    const down = await fetchPlaceValues([place]);
    expect(down[key].tags.map((t) => t.id)).toEqual(["b", "c"]);
    expect(down[key].stale).toBe(true);
  });

  it("a press that nothing has confirmed is not what a stale answer falls back to", async () => {
    answer({
      enabled: true,
      stale: false,
      unavailable: [],
      waiting: {},
      tags: { [key]: [{ id: "a", name: "Acme", kind: "company" }] },
    });
    await fetchPlaceValues([place]);
    // Pressed "b" on while the engine is down, then Undo dropped the waiting row.
    await setPlaceTagsLocally(vi.fn(), place, {
      tags: [
        { id: "a", name: "Acme", kind: "company" },
        { id: "b", name: "Plan", kind: "project" },
      ],
      available: true,
    });
    answer({
      enabled: true,
      stale: true,
      unavailable: [],
      waiting: {},
      tags: { [key]: [] },
    });
    const down = await fetchPlaceValues([place]);
    expect(down[key].tags.map((t) => t.id)).toEqual(["a"]);
  });

  it("a press the engine has confirmed stays when the next read is stale", async () => {
    answer({
      enabled: true,
      stale: false,
      unavailable: [],
      waiting: {},
      tags: { [key]: [{ id: "a", name: "Acme", kind: "company" }] },
    });
    await fetchPlaceValues([place]);
    await setPlaceTagsLocally(vi.fn(), place, {
      tags: [
        { id: "a", name: "Acme", kind: "company" },
        { id: "b", name: "Plan", kind: "project" },
      ],
      available: true,
    });
    confirmPlaceChange(place, { id: "b", name: "Plan", kind: "project" }, "on");
    answer({
      enabled: true,
      stale: true,
      unavailable: [],
      waiting: {},
      tags: { [key]: [] },
    });
    const down = await fetchPlaceValues([place]);
    expect(down[key].tags.map((t) => t.id)).toEqual(["a", "b"]);
  });

  it("confirming a removal and an undone press changes only that tag of the last known tags", async () => {
    answer({
      enabled: true,
      stale: false,
      unavailable: [],
      waiting: {},
      tags: {
        [key]: [
          { id: "a", name: "Acme", kind: "company" },
          { id: "b", name: "Plan", kind: "project" },
        ],
      },
    });
    await fetchPlaceValues([place]);
    confirmPlaceChange(place, { id: "b" }, "off");
    answer({
      enabled: true,
      stale: true,
      unavailable: [],
      waiting: {},
      tags: { [key]: [] },
    });
    expect(
      (await fetchPlaceValues([place]))[key].tags.map((t) => t.id),
    ).toEqual(["a"]);
    confirmPlaceChange(place, { id: "b" }, "on");
    expect(
      (await fetchPlaceValues([place]))[key].tags.map((t) => t.id),
    ).toEqual(["a", "b"]);
  });

  it("a chip whose name is not known yet is left out until the menu gives it", () => {
    const tags = [
      { id: "a", name: "", kind: "topic" as const },
      { id: "b", name: "", kind: "topic" as const },
    ];
    expect(withNames(tags, [{ id: "a", name: "Acme" }])).toEqual([
      { id: "a", name: "Acme", kind: "topic" },
    ]);
  });
});

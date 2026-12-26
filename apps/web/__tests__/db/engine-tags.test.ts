import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";

const settings = vi.hoisted(() => ({
  ENGINE_URL: "http://engine.invalid" as string | undefined,
  ENGINE_SERVICE_KEY: "made-up-service-key" as string | undefined,
  ENGINE_CLAIM_KEY: "made-up-claim-key-of-32-characters!!" as
    | string
    | undefined,
}));
vi.mock("@/env", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/env")>();
  const env = new Proxy(original.env, {
    get: (target, key) =>
      key in settings
        ? settings[key as keyof typeof settings]
        : Reflect.get(target, key),
  });
  return { ...original, env };
});

import prisma from "@/utils/prisma";
import { FakeEngine } from "@/__tests__/helpers/engine-fake";
import {
  decideTagSuggestion,
  type EngineHttpError,
  ingest,
  putTagOn,
} from "@/utils/engine/client";
import { ensureEngineConnection } from "@/utils/engine/identity";
import {
  applyTagStates,
  createTagOnPlaces,
  deletePersonTag,
  deleteTagIfUnused,
  getSubject,
  PartlyChangedError,
  listPersonTags,
  renamePersonTag,
  restoreDeletedTag,
  setTagOnPlaces,
} from "@/utils/engine/tags/apply";
import {
  queueTagChanges,
  sendDueTagChanges,
  sendTagChanges,
} from "@/utils/engine/tags/changes";
import { resolvePlaces } from "@/utils/engine/tags/places";
import { readPlaceTags } from "@/utils/engine/tags/read";
import { placeKey, type TagPlace } from "@/utils/engine/tags/place-types";
import { searchEngine } from "@/utils/engine/search";
import {
  searchStorageFiles,
  storageSearchSchema,
} from "@/utils/storage-ledger/search";
import { getTagMenu } from "@/utils/engine/tags/list";
import { taggedEmailIds } from "@/utils/engine/tags/tagged-emails";
import { taggedFileKeys } from "@/utils/engine/tags/tagged-files";

const users = ["tags-a", "tags-b"];
const mailboxes = ["tags-a", "tags-a2", "tags-b"];
let engine: FakeEngine;
let logged: string[];

vi.setConfig({ testTimeout: 60_000 });

const thread = (box: string, n: number): TagPlace => ({
  kind: "email",
  emailAccountId: box,
  threadId: `thread-${n}`,
});

describe.skipIf(!process.env.RUN_DB_TESTS)("Engine tags", () => {
  beforeEach(async () => {
    await cleanup();
    settings.ENGINE_URL = "http://engine.invalid";
    engine = new FakeEngine();
    vi.stubGlobal("fetch", (url: string, init: RequestInit) =>
      engine.fetch(url, init),
    );
    logged = [];
    for (const level of ["log", "error", "warn", "info"] as const) {
      vi.spyOn(console, level).mockImplementation((...args) => {
        logged.push(args.join(" "));
      });
    }
    await seed();
    for (const box of mailboxes) await index(box, 10);
    // Reads only ask about links the engine has indexed.
    await prisma.engineConnection.updateMany({
      data: { lastFullListAt: new Date() },
    });
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });
  afterAll(cleanup);

  it("an Undo for a person the engine has none of says it cannot be undone", async () => {
    const result = await applyTagStates({
      userId: "tags-nobody",
      entries: [
        {
          place: thread("tags-nobody", 0),
          tagId: "t-none",
          state: "suggested",
          decisionIds: ["d-none"],
        },
      ],
    });
    expect(result).toEqual({ applied: 0, settled: false, outdated: true });
  });

  it("two people: neither sees, puts on, filters by or deletes the other's tag, also with the other's mailbox, file, conversation or tag id", async () => {
    const mine = await tag("tags-a", "Secret plan", "project");
    // B points at A's tag id and A's mailbox with B's own session.
    await expect(
      setTagOnPlaces({
        userId: "tags-b",
        places: [thread("tags-b", 0)],
        tagId: mine.id,
        state: "on",
      }),
    ).resolves.toBeDefined();
    expect(await rows()).toBe(0);
    // B's change row for a tag of A is dropped when the engine answers 404.
    await sendDueTagChanges(new Date(Date.now() + 1000));
    expect(await rows()).toBe(0);
    expect(await listPersonTags("tags-b")).toEqual([]);

    await setTagOnPlaces({
      userId: "tags-a",
      places: [thread("tags-a", 1)],
      tagId: mine.id,
      state: "on",
    });
    // B names A's mailbox and file: nothing is read, nothing is changed.
    const read = await readPlaceTags("tags-b", [thread("tags-a", 1)]);
    expect(read.tags[placeKey(thread("tags-a", 1))] ?? []).toEqual([]);
    await setTagOnPlaces({
      userId: "tags-b",
      places: [thread("tags-a", 1)],
      tagId: mine.id,
      state: "off",
    });
    expect(
      (await readPlaceTags("tags-a", [thread("tags-a", 1)])).tags[
        placeKey(thread("tags-a", 1))
      ],
    ).toHaveLength(1);
    await expect(deletePersonTag("tags-b", mine.id)).rejects.toMatchObject({
      status: 404,
    });
    await expect(
      searchEngine("tags-b", { filters: { item_tags: [mine.id] } }),
    ).rejects.toMatchObject({ status: 404 });
    expect((await listPersonTags("tags-a")).map((t) => t.id)).toEqual([
      mine.id,
    ]);
  });

  it("same tag name, two people, kept apart", async () => {
    const a = await tag("tags-a", "Legal case", "legal");
    const b = await tag("tags-b", "Legal case", "legal");
    expect(a.id).not.toBe(b.id);
    await setTagOnPlaces({
      userId: "tags-a",
      places: [thread("tags-a", 1)],
      tagId: a.id,
      state: "on",
    });
    const readB = await readPlaceTags("tags-b", [thread("tags-b", 1)]);
    expect(readB.tags[placeKey(thread("tags-b", 1))]).toEqual([]);
  });

  it("engine off: lists as today, nothing asked", async () => {
    settings.ENGINE_URL = undefined;
    const before = engine.requests.length;
    const read = await readPlaceTags("tags-a", [thread("tags-a", 1)]);
    expect(read).toEqual({
      enabled: false,
      stale: false,
      tags: {},
      waiting: {},
      unavailable: [],
    });
    await expect(
      setTagOnPlaces({
        userId: "tags-a",
        places: [thread("tags-a", 1)],
        tagId: "x",
        state: "on",
      }),
    ).rejects.toThrow();
    expect(engine.requests.length).toBe(before);
    expect(await rows()).toBe(0);
  });

  it("engine down: the chip stays, the change arrives later, once", async () => {
    const t = await tag("tags-a", "Topic", "topic");
    engine.down = 503;
    await setTagOnPlaces({
      userId: "tags-a",
      places: [thread("tags-a", 2)],
      tagId: t.id,
      state: "on",
    });
    expect(await rows()).toBe(1);
    // Still down: the read lays the waiting row over what it has (the chip
    // stays, its name comes from the tags the page already holds).
    const downRead = await readPlaceTags("tags-a", [thread("tags-a", 2)]);
    expect(downRead.stale).toBe(true);
    expect(
      downRead.tags[placeKey(thread("tags-a", 2))].map((c) => c.id),
    ).toEqual([t.id]);
    engine.down = null;
    const chips = (await readPlaceTags("tags-a", [thread("tags-a", 2)])).tags[
      placeKey(thread("tags-a", 2))
    ];
    expect(chips.map((c) => c.name)).toEqual(["Topic"]);
    const later = new Date(Date.now() + 2 * 60 * 60_000);
    await sendDueTagChanges(later);
    await sendDueTagChanges(later);
    expect(await rows()).toBe(0);
    const puts = engine.requests.filter(
      (r) => r.path === `/v1/tags/${t.id}/items` && r.person,
    );
    // the state before could not be read, so the send waited for the cron;
    // the second pass finds nothing
    expect(puts).toHaveLength(1);
    expect(engine.tagUses.size).toBe(1);
  });

  it("an email of the last minute gets its tag when indexed", async () => {
    const t = await tag("tags-a", "Fresh", "topic");
    const place = thread("tags-a", 99);
    await setTagOnPlaces({
      userId: "tags-a",
      places: [place],
      tagId: t.id,
      state: "on",
    });
    expect(await rows()).toBe(1);
    expect(engine.tagUses.size).toBe(0);
    // chip stays meanwhile
    expect(
      (await readPlaceTags("tags-a", [place])).tags[placeKey(place)],
    ).toHaveLength(1);
    await index("tags-a", 1, 99);
    await sendDueTagChanges(new Date(Date.now() + 2 * 60 * 60_000));
    expect(await rows()).toBe(0);
    expect(engine.tagUses.size).toBe(1);
  });

  it("on, off, on ends on, also when the first answer comes last", async () => {
    const t = await tag("tags-a", "Flip", "topic");
    const place = thread("tags-a", 3);
    let held = true;
    let release: () => void = () => {};
    const gate = new Promise<void>((r) => (release = r));
    engine.onRequest = async (r) => {
      if (held && r.path === `/v1/tags/${t.id}/items`) {
        held = false;
        await gate;
      }
    };
    const first = setTagOnPlaces({
      userId: "tags-a",
      places: [place],
      tagId: t.id,
      state: "on",
    });
    await new Promise((r) => setTimeout(r, 50));
    await setTagOnPlaces({
      userId: "tags-a",
      places: [place],
      tagId: t.id,
      state: "off",
    });
    await setTagOnPlaces({
      userId: "tags-a",
      places: [place],
      tagId: t.id,
      state: "on",
    });
    release();
    await first;
    await sendDueTagChanges(new Date(Date.now() + 2 * 60 * 60_000));
    expect(await rows()).toBe(0);
    const uses = [...engine.tagUses.values()];
    expect(uses).toHaveLength(1);
    expect(uses[0].suggested).toBe(false);
    expect(
      (await readPlaceTags("tags-a", [place])).tags[placeKey(place)],
    ).toHaveLength(1);
  });

  it("Undo restores the mixed state of ten emails in two mailboxes", async () => {
    // An engine that does not know lists in decisions: the plain way.
    engine.decisionsOn = true;
    engine.decisionListsOn = false;
    const t = await tag("tags-a", "Mixed", "project");
    const places = [
      ...Array.from({ length: 5 }, (_, n) => thread("tags-a", n)),
      ...Array.from({ length: 5 }, (_, n) => thread("tags-a2", n)),
    ];
    // Some have it, some a suggestion, some nothing.
    await applyTagStates({
      userId: "tags-a",
      entries: places.map((place, n) => ({
        place,
        tagId: t.id,
        state: n % 3 === 0 ? "on" : n % 3 === 1 ? "suggested" : "off",
      })),
    });
    const state = async () =>
      Object.fromEntries(
        Object.entries((await readPlaceTags("tags-a", places)).tags).map(
          ([k, v]) => [k, v.map((u) => (u.suggested ? "s" : "on"))],
        ),
      );
    const start = await state();
    const { before } = await setTagOnPlaces({
      userId: "tags-a",
      places,
      tagId: t.id,
      state: "on",
    });
    expect(Object.values(await state()).every((v) => v[0] === "on")).toBe(true);
    await applyTagStates({ userId: "tags-a", entries: before });
    expect(await state()).toEqual(start);
  });

  it("a refused suggestion comes back", async () => {
    // An engine that does not know lists in decisions: the plain way.
    engine.decisionsOn = true;
    engine.decisionListsOn = false;
    const t = await tag("tags-a", "Refuse", "topic");
    const place: TagPlace = { kind: "file", fileId: "sf-a-0" };
    await applyTagStates({
      userId: "tags-a",
      entries: [{ place, tagId: t.id, state: "suggested" }],
    });
    const { before } = await setTagOnPlaces({
      userId: "tags-a",
      places: [place],
      tagId: t.id,
      state: "off",
    });
    expect(before[0]).toMatchObject({ state: "suggested", prelude: "on,off" });
    const read = async () =>
      (await readPlaceTags("tags-a", [place])).tags[placeKey(place)];
    expect(await read()).toEqual([]);
    await applyTagStates({ userId: "tags-a", entries: before });
    expect((await read()).map((u) => !!u.suggested)).toEqual([true]);
  });

  it("a refused suggestion on an email conversation comes back as a suggestion, not accepted", async () => {
    // An engine that does not know lists in decisions: the plain way.
    engine.decisionsOn = true;
    engine.decisionListsOn = false;
    const t = await tag("tags-a", "Refuse mail", "topic");
    const place = thread("tags-a", 5);
    await applyTagStates({
      userId: "tags-a",
      entries: [{ place, tagId: t.id, state: "suggested" }],
    });
    const { before } = await setTagOnPlaces({
      userId: "tags-a",
      places: [place],
      tagId: t.id,
      state: "off",
    });
    await applyTagStates({ userId: "tags-a", entries: before });
    const read = (await readPlaceTags("tags-a", [place])).tags[placeKey(place)];
    expect(read.map((u) => !!u.suggested)).toEqual([true]);
    // and an accept that is undone is a suggestion again too
    const accepted = await setTagOnPlaces({
      userId: "tags-a",
      places: [place],
      tagId: t.id,
      state: "on",
    });
    await applyTagStates({ userId: "tags-a", entries: accepted.before });
    expect(
      (await readPlaceTags("tags-a", [place])).tags[placeKey(place)].map(
        (u) => !!u.suggested,
      ),
    ).toEqual([true]);
  });

  it("newest engine: refuse a suggestion, undo, refuse again; the suggestion comes back each time", async () => {
    engine.decisionsOn = true;
    const t = await tag("tags-a", "Refuse twice", "topic");
    const places: TagPlace[] = [
      { kind: "file", fileId: "sf-a-0" },
      thread("tags-a", 6),
    ];
    await applyTagStates({
      userId: "tags-a",
      entries: places.map((place) => ({
        place,
        tagId: t.id,
        state: "suggested" as const,
      })),
    });
    // The engine keeps a plain take-off as a refusal: only a decision comes back.
    engine.refusesTakeOff = true;
    const read = async () =>
      Object.values((await readPlaceTags("tags-a", places)).tags).map((v) =>
        v.map((u) => !!u.suggested),
      );
    for (let round = 0; round < 2; round++) {
      const { before, settled } = await setTagOnPlaces({
        userId: "tags-a",
        places,
        tagId: t.id,
        state: "off",
      });
      expect(settled).toBe(true);
      expect(before.every((b) => b.decisionIds)).toBe(true);
      expect(await read()).toEqual([[], []]);
      expect(await rows()).toBe(0);
      await applyTagStates({ userId: "tags-a", entries: before });
      expect(await read()).toEqual([[true], [true]]);
    }
    expect(
      engine.requests.filter((r) => r.path === "/v1/decisions"),
    ).toHaveLength(2);
  });

  it("the fake engine is as strict as the engine: other fields throw, an unknown action is 400", async () => {
    engine.decisionsOn = true;
    const t = await tag("tags-a", "Strict", "topic");
    const subject = (await getSubject("tags-a"))!;
    const items = [{ connection_id: "x", item_id: "y" }];
    const status = (action: string, extra: object) =>
      decideTagSuggestion(
        subject,
        t.id,
        action as "refuse",
        {
          items,
          ...extra,
        } as never,
      ).then(
        () => 200,
        (e: EngineHttpError) => e.status,
      );
    // The fake throws, which the client reports as no answer at all.
    expect(await status("refuse", { answer: "refuse" })).toBe(0);
    expect(await status("refuse", { note: "x" })).toBe(0);
    expect(engine.unknownFields).toHaveLength(2);
    engine.unknownFields = [];
    expect(await status("forget", {})).toBe(400);
    expect(await status("refuse", { items: "no" })).toBe(400);
    expect(await status("refuse", {})).toBe(200);
  });

  it("an engine that does not know lists in decisions answers 400: one plain take-off or put-on, no error", async () => {
    engine.decisionsOn = true;
    engine.decisionListsOn = false;
    const places: TagPlace[] = [
      { kind: "file", fileId: "sf-a-0" },
      thread("tags-a", 7),
    ];
    for (const state of ["off", "on"] as const) {
      // A refusal is kept, so each round has a tag of its own.
      const t = await tag("tags-a", `No lists ${state}`, "topic");
      await applyTagStates({
        userId: "tags-a",
        entries: places.map((place) => ({
          place,
          tagId: t.id,
          state: "suggested" as const,
        })),
      });
      engine.requests.length = 0;
      const { settled } = await setTagOnPlaces({
        userId: "tags-a",
        places,
        tagId: t.id,
        state,
      });
      expect(settled).toBe(true);
      const paths = engine.requests.map((r) => r.path);
      expect(paths.filter((p) => p === "/v1/decisions")).toHaveLength(1);
      // The plain way, as before decisions: one request per mailbox or drive
      // (a suggestion first goes on, then off), together the same items and threads.
      const plain = engine.requests.filter((r) =>
        /^\/v1\/tags\/[^/]+\/items(\/remove)?$/.test(r.path),
      );
      const last = plain.filter((r) =>
        r.path.endsWith(state === "off" ? "/items/remove" : "/items"),
      );
      expect(last.flatMap((r) => r.body.items ?? []).length).toBeGreaterThan(0);
      expect(last.flatMap((r) => r.body.threads ?? []).length).toBeGreaterThan(
        0,
      );
    }
  });

  it("newest engine: refusing a conversation and undoing it brings the suggestion back; a later change says Can't undo once", async () => {
    engine.decisionsOn = true;
    const t = await tag("tags-a", "Thread refuse", "topic");
    const place = thread("tags-a", 8);
    await applyTagStates({
      userId: "tags-a",
      entries: [{ place, tagId: t.id, state: "suggested" }],
    });
    engine.refusesTakeOff = true;
    const read = async () =>
      (await readPlaceTags("tags-a", [place])).tags[placeKey(place)].map(
        (u) => !!u.suggested,
      );
    const first = await setTagOnPlaces({
      userId: "tags-a",
      places: [place],
      tagId: t.id,
      state: "off",
    });
    expect(first.before[0].decisionIds).toBeTruthy();
    expect(await read()).toEqual([]);
    expect(
      (await applyTagStates({ userId: "tags-a", entries: first.before }))
        .settled,
    ).toBe(true);
    expect(await read()).toEqual([true]);

    const second = await setTagOnPlaces({
      userId: "tags-a",
      places: [place],
      tagId: t.id,
      state: "off",
    });
    await setTagOnPlaces({
      userId: "tags-a",
      places: [place],
      tagId: t.id,
      state: "on",
    });
    const undone = await applyTagStates({
      userId: "tags-a",
      entries: second.before,
    });
    expect(undone).toMatchObject({ settled: false, outdated: true });
    expect(await read()).toEqual([false]);
  });

  it("Undo after another change is outdated and the screen shows the tag as it is", async () => {
    engine.decisionsOn = true;
    const t = await tag("tags-a", "Outdated", "topic");
    const place: TagPlace = { kind: "file", fileId: "sf-a-1" };
    await applyTagStates({
      userId: "tags-a",
      entries: [{ place, tagId: t.id, state: "suggested" }],
    });
    const { before } = await setTagOnPlaces({
      userId: "tags-a",
      places: [place],
      tagId: t.id,
      state: "off",
    });
    // Put on by hand meanwhile.
    await setTagOnPlaces({
      userId: "tags-a",
      places: [place],
      tagId: t.id,
      state: "on",
    });
    const undone = await applyTagStates({ userId: "tags-a", entries: before });
    expect(undone.settled).toBe(false);
    expect(
      engine.requests.some(
        (r) => r.path.endsWith("/undo") && r.method === "POST",
      ),
    ).toBe(true);
    expect(
      (await readPlaceTags("tags-a", [place])).tags[placeKey(place)].map(
        (u) => !!u.suggested,
      ),
    ).toEqual([false]);
  });

  it("Undo while the engine does not answer still puts the accepted tags back", async () => {
    engine.decisionsOn = true;
    const t = await tag("tags-a", "Mixed undo", "topic");
    const accepted = thread("tags-a", 7);
    const suggested: TagPlace = { kind: "file", fileId: "sf-a-1" };
    await applyTagStates({
      userId: "tags-a",
      entries: [
        { place: accepted, tagId: t.id, state: "on" },
        { place: suggested, tagId: t.id, state: "suggested" },
      ],
    });
    const { before } = await setTagOnPlaces({
      userId: "tags-a",
      places: [accepted, suggested],
      tagId: t.id,
      state: "off",
    });
    engine.forced.push({
      status: 503,
      code: "storage_unavailable",
      match: (r) => r.path.endsWith("/undo"),
    });
    await expect(
      applyTagStates({ userId: "tags-a", entries: before }),
    ).rejects.toMatchObject({ status: 503 });
    const read = (await readPlaceTags("tags-a", [accepted])).tags[
      placeKey(accepted)
    ];
    expect(read.map((u) => !!u.suggested)).toEqual([false]);
  });

  it("an Undo that is outdated for one place is not recorded as done for the others", async () => {
    engine.decisionsOn = true;
    const t = await tag("tags-a", "Outdated batch", "topic");
    const places: TagPlace[] = [
      thread("tags-a", 8),
      { kind: "file", fileId: "sf-a-1" },
    ];
    await applyTagStates({
      userId: "tags-a",
      entries: places.map((place) => ({
        place,
        tagId: t.id,
        state: "suggested" as const,
      })),
    });
    const { before } = await setTagOnPlaces({
      userId: "tags-a",
      places,
      tagId: t.id,
      state: "off",
    });
    await setTagOnPlaces({
      userId: "tags-a",
      places: [places[0]],
      tagId: t.id,
      state: "on",
    });
    const undone = await applyTagStates({ userId: "tags-a", entries: before });
    expect(undone.settled).toBe(false);
  });

  it("newest engine: accepting a suggestion is a decision too, and Undo brings the suggestion back", async () => {
    engine.decisionsOn = true;
    engine.refusesTakeOff = true;
    const t = await tag("tags-a", "Accept undo", "topic");
    const place: TagPlace = { kind: "file", fileId: "sf-a-0" };
    await applyTagStates({
      userId: "tags-a",
      entries: [{ place, tagId: t.id, state: "suggested" }],
    });
    const { before } = await setTagOnPlaces({
      userId: "tags-a",
      places: [place],
      tagId: t.id,
      state: "on",
    });
    expect(before[0].decisionIds).toBeTruthy();
    const read = async () =>
      (await readPlaceTags("tags-a", [place])).tags[placeKey(place)].map(
        (u) => !!u.suggested,
      );
    expect(await read()).toEqual([false]);
    await applyTagStates({ userId: "tags-a", entries: before });
    expect(await read()).toEqual([true]);
  });

  it("a refusal whose first answer is late is still one decision", async () => {
    engine.decisionsOn = true;
    const t = await tag("tags-a", "Late answer", "topic");
    const place: TagPlace = { kind: "file", fileId: "sf-a-0" };
    await applyTagStates({
      userId: "tags-a",
      entries: [{ place, tagId: t.id, state: "suggested" }],
    });
    let first = true;
    engine.onRequest = async (r) => {
      if (r.path === "/v1/decisions" && first) {
        first = false;
        await new Promise((resolve) => setTimeout(resolve, 3500));
      }
    };
    const { before } = await setTagOnPlaces({
      userId: "tags-a",
      places: [place],
      tagId: t.id,
      state: "off",
    });
    expect(before[0].decisionIds).toBeTruthy();
    await new Promise((resolve) => setTimeout(resolve, 1500));
    expect(engine.decisions.size).toBe(1);
  });

  it("a press that waits is not overtaken by a decision: the newest press goes the plain way", async () => {
    engine.decisionsOn = true;
    const t = await tag("tags-a", "Waiting", "topic");
    const place: TagPlace = { kind: "file", fileId: "sf-a-0" };
    await applyTagStates({
      userId: "tags-a",
      entries: [{ place, tagId: t.id, state: "suggested" }],
    });
    // An Undo that has not gone yet.
    await applyTagStates({
      userId: "tags-a",
      entries: [{ place, tagId: t.id, state: "suggested", prelude: "on,off" }],
      delaySend: true,
    });
    expect(await rows()).toBeGreaterThan(0);
    const { before } = await setTagOnPlaces({
      userId: "tags-a",
      places: [place],
      tagId: t.id,
      state: "on",
    });
    expect(before[0].decisionIds).toBeUndefined();
    expect(engine.requests.some((r) => r.path === "/v1/decisions")).toBe(false);
  });

  it("an engine without the route (404) or failing (500): the person is told, one warning with the code, no tag in the log, no plain press", async () => {
    for (const [status, code] of [
      [404, "not_found"],
      [500, "internal_error"],
    ] as const) {
      engine.decisionsOn = true;
      engine.forced = [
        {
          status,
          code,
          match: (r) => r.path === "/v1/decisions",
        },
      ];
      logged.length = 0;
      const t = await tag("tags-a", `Secret topic ${status}`, "topic");
      const place: TagPlace = { kind: "file", fileId: "sf-a-0" };
      await applyTagStates({
        userId: "tags-a",
        entries: [{ place, tagId: t.id, state: "suggested" }],
      });
      engine.requests.length = 0;
      await expect(
        setTagOnPlaces({
          userId: "tags-a",
          places: [place],
          tagId: t.id,
          state: "off",
        }),
      ).rejects.toMatchObject({ status, code });
      expect(
        engine.requests.filter((r) => /\/v1\/tags\/[^/]+\/items/.test(r.path)),
      ).toEqual([]);
      const warnings = logged.filter((l) =>
        l.includes("Tag decision not sent"),
      );
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toContain(code);
      expect(logged.join("\n")).not.toContain("Secret topic");
      engine.forced = [];
    }
  });

  it("more than 500 conversations in one click: parts of 500, one undo takes them all back", async () => {
    engine.decisionsOn = true;
    await index("tags-a", 520, 10);
    const t = await tag("tags-a", "Many", "topic");
    const places = Array.from({ length: 520 }, (_, i) => thread("tags-a", i));
    for (let i = 0; i < places.length; i += 100)
      await applyTagStates({
        userId: "tags-a",
        entries: places.slice(i, i + 100).map((place) => ({
          place,
          tagId: t.id,
          state: "suggested" as const,
        })),
      });
    engine.requests.length = 0;
    const { before } = await setTagOnPlaces({
      userId: "tags-a",
      places,
      tagId: t.id,
      state: "off",
    });
    const decisions = engine.requests.filter((r) => r.path === "/v1/decisions");
    expect(decisions.map((r) => (r.body.threads ?? []).length)).toEqual([
      500, 20,
    ]);
    expect(engine.decisions.size).toBe(2);
    expect(before[0].decisionIds).toHaveLength(1);
    expect(before[519].decisionIds).toHaveLength(1);
    const { settled, outdated } = await applyTagStates({
      userId: "tags-a",
      entries: before,
    });
    expect({ settled, outdated }).toEqual({ settled: true, outdated: false });
    expect([...engine.decisions.values()].every((d) => d.undone)).toBe(true);
    const read = await readPlaceTags("tags-a", [places[0], places[519]]);
    expect(
      Object.values(read.tags).map((u) => u.map((x) => !!x.suggested)),
    ).toEqual([[true], [true]]);
  });

  describe("a click of two parts", () => {
    const secondPart = (r: { path: string; body?: any }) =>
      r.path === "/v1/decisions" && (r.body?.threads ?? []).length === 20;
    const setup = async (name: string) => {
      engine.decisionsOn = true;
      await index("tags-a", 520, 10);
      const t = await tag("tags-a", name, "topic");
      const places = Array.from({ length: 520 }, (_, i) => thread("tags-a", i));
      for (let i = 0; i < places.length; i += 100)
        await applyTagStates({
          userId: "tags-a",
          entries: places.slice(i, i + 100).map((place) => ({
            place,
            tagId: t.id,
            state: "suggested" as const,
          })),
        });
      logged.length = 0;
      return { t, places };
    };

    it("the second part fails: nothing stays decided, one warning", async () => {
      const { t, places } = await setup("Secret many a");
      engine.forced = [
        { status: 500, code: "internal_error", match: secondPart },
      ];
      await expect(
        setTagOnPlaces({
          userId: "tags-a",
          places,
          tagId: t.id,
          state: "off",
        }),
      ).rejects.toMatchObject({ status: 500, code: "internal_error" });
      engine.forced = [];
      expect(engine.decisions.size).toBe(1);
      expect([...engine.decisions.values()].every((d) => d.undone)).toBe(true);
      const warnings = logged.filter((l) =>
        l.includes("Tag decision not sent"),
      );
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toContain("internal_error");
      expect(logged.join("\n")).not.toContain("Secret many");
    });

    it("the second part fails and taking back the first fails too: the person is told some may have changed", async () => {
      const { t, places } = await setup("Secret many b");
      engine.forced = [
        { status: 500, code: "internal_error", match: secondPart },
        {
          status: 500,
          code: "internal_error",
          match: (r) => /^\/v1\/decisions\/[^/]+\/undo$/.test(r.path),
        },
      ];
      await expect(
        setTagOnPlaces({
          userId: "tags-a",
          places,
          tagId: t.id,
          state: "off",
        }),
      ).rejects.toBeInstanceOf(PartlyChangedError);
      engine.forced = [];
      const warnings = logged.filter((l) =>
        l.includes("Tag decision partly done and not taken back"),
      );
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toContain("internal_error");
      expect(warnings[0]).toContain("partsLeft");
      expect(warnings[0]).toMatch(/partsLeft\W+1\b/);
      expect(
        [...engine.decisions.values()].filter((d) => !d.undone),
      ).toHaveLength(1);
      expect(logged.some((l) => l.includes("Tag decision not sent"))).toBe(
        false,
      );
      expect(logged.join("\n")).not.toContain("Secret many");
    });

    it.each([
      [404, "not_found"],
      [409, "undo_outdated"],
    ])("the second part fails and taking back the first answers %s: the plain failure, no partly done", async (status, code) => {
      const { t, places } = await setup(`Secret many ${status}`);
      engine.forced = [
        { status: 500, code: "internal_error", match: secondPart },
        {
          status,
          code,
          match: (r) => /^\/v1\/decisions\/[^/]+\/undo$/.test(r.path),
        },
      ];
      await expect(
        setTagOnPlaces({
          userId: "tags-a",
          places,
          tagId: t.id,
          state: "off",
        }),
      ).rejects.toMatchObject({ status: 500, code: "internal_error" });
      engine.forced = [];
      expect(
        logged.some((l) =>
          l.includes("Tag decision partly done and not taken back"),
        ),
      ).toBe(false);
      expect(
        logged.filter((l) => l.includes("Tag decision not sent")),
      ).toHaveLength(1);
    });

    it("Undo pressed twice, the second part failing the first time: the second press ends well", async () => {
      const { t, places } = await setup("Many c");
      const { before } = await setTagOnPlaces({
        userId: "tags-a",
        places,
        tagId: t.id,
        state: "off",
      });
      let undos = 0;
      engine.forced = [
        {
          status: 500,
          code: "internal_error",
          match: (r) =>
            /^\/v1\/decisions\/[^/]+\/undo$/.test(r.path) && ++undos === 2,
        },
      ];
      await expect(
        applyTagStates({ userId: "tags-a", entries: before }),
      ).rejects.toMatchObject({ status: 500 });
      engine.forced = [];
      const again = await applyTagStates({ userId: "tags-a", entries: before });
      expect({ settled: again.settled, outdated: again.outdated }).toEqual({
        settled: true,
        outdated: false,
      });
      expect([...engine.decisions.values()].every((d) => d.undone)).toBe(true);
    });
  });

  it("engine down: Undo does not take away the tags that were there before", async () => {
    const t = await tag("tags-a", "Before", "project");
    const places = Array.from({ length: 10 }, (_, n) => thread("tags-a", n));
    await applyTagStates({
      userId: "tags-a",
      entries: places
        .slice(0, 5)
        .map((place) => ({ place, tagId: t.id, state: "on" as const })),
    });
    expect(engine.tagUses.size).toBe(5);
    engine.down = 503;
    const { before } = await setTagOnPlaces({
      userId: "tags-a",
      places,
      tagId: t.id,
      state: "on",
    });
    expect(before.every((b) => b.state === "unknown")).toBe(true);
    // a moment to Undo before anything goes out
    const waitingRows = await prisma.engineTagChange.findMany({});
    expect(waitingRows).toHaveLength(10);
    expect(
      waitingRows.every((r) => r.nextTryAt.getTime() > Date.now() + 10_000),
    ).toBe(true);
    await applyTagStates({ userId: "tags-a", entries: before });
    expect(await rows()).toBe(0);
    engine.down = null;
    await sendDueTagChanges(new Date(Date.now() + 2 * 60 * 60_000));
    expect(engine.tagUses.size).toBe(5);
    expect([...engine.tagUses.values()].every((u) => !u.suggested)).toBe(true);
  });

  it("a press that comes between the read and the claim is sent with its new state", async () => {
    const t = await tag("tags-a", "Between", "topic");
    const a = thread("tags-a", 1);
    const b = thread("tags-a", 2);
    const resolved = await resolvePlaces("tags-a", [a, b]);
    const targetOf = (p: TagPlace) => resolved!.targets.get(placeKey(p))![0];
    await queueTagChanges({
      personId: resolved!.subject.personId,
      wishes: [a, b].map((p) => ({
        target: targetOf(p),
        tagId: t.id,
        state: "on" as const,
      })),
    });
    const original = prisma.engineTagChange.updateMany.bind(
      prisma.engineTagChange,
    );
    let pressed = false;
    vi.spyOn(prisma.engineTagChange, "updateMany").mockImplementation((async (
      args: never,
    ) => {
      if (!pressed) {
        pressed = true;
        await queueTagChanges({
          personId: resolved!.subject.personId,
          wishes: [{ target: targetOf(b), tagId: t.id, state: "off" as const }],
        });
      }
      return original(args);
    }) as never);
    await sendTagChanges({ subject: resolved!.subject });
    vi.restoreAllMocks();
    const read = (await readPlaceTags("tags-a", [a, b])).tags;
    expect(read[placeKey(a)]).toHaveLength(1);
    expect(read[placeKey(b)]).toEqual([]);
    expect(engine.tagUses.size).toBe(1);
    expect(await rows()).toBe(0);
  });

  it("the same place twice in one press is stored once, the last wish winning", async () => {
    const t = await tag("tags-a", "Twice", "topic");
    const place = thread("tags-a", 3);
    const resolved = await resolvePlaces("tags-a", [place]);
    const target = resolved!.targets.get(placeKey(place))![0];
    await queueTagChanges({
      personId: resolved!.subject.personId,
      wishes: [
        { target, tagId: t.id, state: "on" },
        { target, tagId: t.id, state: "off" },
      ],
    });
    const stored = await prisma.engineTagChange.findMany({});
    expect(stored).toHaveLength(1);
    expect(stored[0].state).toBe("off");
  });

  it("a removal that waits is not brought back by Undo of a deleted tag", async () => {
    const t = await tag("tags-a", "Removed", "project");
    const file: TagPlace = { kind: "file", fileId: "sf-a-0" };
    await setTagOnPlaces({
      userId: "tags-a",
      places: [file],
      tagId: t.id,
      state: "on",
    });
    engine.down = 503;
    await setTagOnPlaces({
      userId: "tags-a",
      places: [file],
      tagId: t.id,
      state: "off",
    });
    engine.down = null;
    expect(await rows()).toBeGreaterThan(0);
    const deleted = await deletePersonTag("tags-a", t.id);
    expect(deleted?.uses).toEqual([]);
  });

  it("a removal of an email that waits is not brought back by Undo of a deleted tag; another tagged email is", async () => {
    const t = await tag("tags-a", "Removed mail", "project");
    const places = [thread("tags-a", 1), thread("tags-a", 2)];
    await setTagOnPlaces({
      userId: "tags-a",
      places,
      tagId: t.id,
      state: "on",
    });
    engine.down = 503;
    await setTagOnPlaces({
      userId: "tags-a",
      places: [places[0]],
      tagId: t.id,
      state: "off",
    });
    engine.down = null;
    expect(await rows()).toBeGreaterThan(0);
    const deleted = await deletePersonTag("tags-a", t.id);
    const back = await restoreDeletedTag({
      userId: "tags-a",
      name: deleted!.tag.name,
      kind: deleted!.tag.kind,
      uses: deleted!.uses,
    });
    const read = (await readPlaceTags("tags-a", places)).tags;
    expect(read[placeKey(places[0])] ?? []).toEqual([]);
    expect(read[placeKey(places[1])]?.map((u) => u.id)).toEqual([back!.id]);
  });

  it("Undo of a delete gives emails back as conversations, so a later removal wins", async () => {
    const t = await tag("tags-a", "Mail restore", "topic");
    const p = thread("tags-a", 3);
    await setTagOnPlaces({
      userId: "tags-a",
      places: [p],
      tagId: t.id,
      state: "on",
    });
    const deleted = await deletePersonTag("tags-a", t.id);
    expect(deleted?.uses.map((u) => u.refKind)).toEqual(["thread"]);
    expect(deleted?.uses[0].ref).toBe("thread-3");
    // The restored uses cannot go out yet; the creation of the tag can.
    engine.forced.push({
      status: 503,
      code: "storage_unavailable",
      match: (r) => r.path.endsWith("/items"),
    });
    const back = await restoreDeletedTag({
      userId: "tags-a",
      name: deleted!.tag.name,
      kind: deleted!.tag.kind,
      uses: deleted!.uses,
    });
    engine.forced = [];
    // The person takes it off before the restored use has gone out.
    await setTagOnPlaces({
      userId: "tags-a",
      places: [p],
      tagId: back!.id,
      state: "off",
    });
    await sendDueTagChanges(new Date(Date.now() + 3_600_000));
    expect(
      (await readPlaceTags("tags-a", [p])).tags[placeKey(p)] ?? [],
    ).toEqual([]);
  });

  it("more than 10,000 uses: the delete says so", async () => {
    const t = await tag("tags-a", "Huge", "topic");
    const link = await ensureEngineConnection({
      source: "gmail",
      sourceRowId: "tags-a2",
    });
    await ingest({
      person_id: link!.personId,
      org_id: link!.orgId,
      connection_id: link!.connectionId,
      source: "gmail",
      epoch: link!.epoch,
      batch_id: "huge",
      items: Array.from({ length: 10_001 }, (_, i) => ({
        item_id: `huge-${i}`,
        kind: "email" as const,
        version: 1,
        op: "upsert" as const,
        container: { thread: `huge-thread-${i}` },
      })),
    });
    const subject = { personId: link!.personId, orgId: link!.orgId };
    for (let i = 0; i < 10_001; i += 500)
      await putTagOn(subject, t.id, {
        items: Array.from({ length: Math.min(500, 10_001 - i) }, (_, k) => ({
          connection_id: link!.connectionId,
          item_id: `huge-${i + k}`,
        })),
      });
    const deleted = await deletePersonTag("tags-a", t.id);
    expect(deleted?.uses).toHaveLength(10_000);
    expect(deleted?.truncated).toBe(true);
  });

  it("a delete whose answer is lost still gives the Undo", async () => {
    const t = await tag("tags-a", "Lost answer", "topic");
    await setTagOnPlaces({
      userId: "tags-a",
      places: [thread("tags-a", 4)],
      tagId: t.id,
      state: "on",
    });
    vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
      const response = await engine.fetch(url, init);
      if (init.method === "DELETE") throw new Error("made-up lost answer");
      return response;
    });
    const deleted = await deletePersonTag("tags-a", t.id);
    expect(deleted?.uses).toHaveLength(1);
    expect(await listPersonTags("tags-a")).toEqual([]);
  });

  it("a suggestion that waits is not brought back as accepted by Undo of a delete", async () => {
    const t = await tag("tags-a", "Sugg", "topic");
    const p = thread("tags-a", 5);
    await setTagOnPlaces({
      userId: "tags-a",
      places: [p],
      tagId: t.id,
      state: "on",
    });
    engine.down = 503;
    await setTagOnPlaces({
      userId: "tags-a",
      places: [p],
      tagId: t.id,
      state: "suggested",
    });
    engine.down = null;
    const deleted = await deletePersonTag("tags-a", t.id);
    expect(deleted?.uses).toEqual([]);
  });

  it("a send that runs keeps a second sender away; a press that comes meanwhile is sent after it", async () => {
    const t = await tag("tags-a", "Lease", "topic");
    const place = thread("tags-a", 6);
    engine.slowMs = 150;
    const first = setTagOnPlaces({
      userId: "tags-a",
      places: [place],
      tagId: t.id,
      state: "on",
    });
    await new Promise((r) => setTimeout(r, 40));
    // a cron pass at the same moment finds the row leased
    await sendDueTagChanges(() => new Date());
    await first;
    engine.slowMs = 0;
    const puts = engine.requests.filter(
      (r) => r.path === `/v1/tags/${t.id}/items` && r.person,
    );
    expect(puts).toHaveLength(1);
    expect(await rows()).toBe(0);
  });

  it("a new press on a row that is backing off is sent at once", async () => {
    const t = await tag("tags-a", "Backoff", "topic");
    const place = thread("tags-a", 7);
    engine.down = 503;
    await setTagOnPlaces({
      userId: "tags-a",
      places: [place],
      tagId: t.id,
      state: "on",
    });
    const row = await prisma.engineTagChange.findFirstOrThrow({});
    expect(row.nextTryAt.getTime()).toBeGreaterThan(Date.now());
    engine.down = null;
    await setTagOnPlaces({
      userId: "tags-a",
      places: [place],
      tagId: t.id,
      state: "off",
    });
    expect(await rows()).toBe(0);
    expect(engine.tagUses.size).toBe(0);
  });

  it("only the engine's own not found drops waiting presses", async () => {
    const t = await tag("tags-a", "Gone", "topic");
    engine.forced.push({
      status: 404,
      code: "gateway_unknown",
      match: (r) => r.path === `/v1/tags/${t.id}/items`,
    });
    await setTagOnPlaces({
      userId: "tags-a",
      places: [thread("tags-a", 1)],
      tagId: t.id,
      state: "on",
    });
    expect(await rows()).toBe(1);
    engine.forced.length = 0;
    await prisma.engineTagChange.updateMany({
      data: { nextTryAt: new Date(0) },
    });
    await sendDueTagChanges();
    expect(await rows()).toBe(0);
    expect(engine.tagUses.size).toBe(1);
  });

  it("Undo of a deleted tag", async () => {
    const t = await tag("tags-a", "Doomed", "company");
    const places: TagPlace[] = [
      thread("tags-a", 1),
      { kind: "file", fileId: "sf-a-0" },
    ];
    await setTagOnPlaces({
      userId: "tags-a",
      places,
      tagId: t.id,
      state: "on",
    });
    const deleted = await deletePersonTag("tags-a", t.id);
    expect(await listPersonTags("tags-a")).toEqual([]);
    expect(deleted?.uses.length).toBeGreaterThan(0);
    const back = await restoreDeletedTag({
      userId: "tags-a",
      name: deleted!.tag.name,
      kind: deleted!.tag.kind,
      uses: deleted!.uses,
    });
    const names = (await readPlaceTags("tags-a", places)).tags;
    expect(
      Object.values(names)
        .flat()
        .map((u) => u.id),
    ).toEqual([back!.id, back!.id]);
  });

  it("Undo of a new tag also deletes it if nothing else has it", async () => {
    const made = await createTagOnPlaces({
      userId: "tags-a",
      name: "Brand new",
      kind: "topic",
      places: [thread("tags-a", 1)],
    });
    expect(made?.created).toBe(true);
    expect((await deleteTagIfUnused("tags-a", made!.tag.id)).deleted).toBe(
      false,
    );
    await applyTagStates({ userId: "tags-a", entries: made!.before });
    expect((await deleteTagIfUnused("tags-a", made!.tag.id)).deleted).toBe(
      true,
    );
    expect(await listPersonTags("tags-a")).toEqual([]);
  });

  it("a taken name on rename is refused", async () => {
    await tag("tags-a", "One", "topic");
    const two = await tag("tags-a", "Two", "topic");
    await expect(
      renamePersonTag("tags-a", two.id, "one"),
    ).rejects.toMatchObject({
      status: 409,
    });
    expect((await renamePersonTag("tags-a", two.id, "Three"))?.name).toBe(
      "Three",
    );
  });

  it("a conversation keeps its tag after 31 days", async () => {
    const t = await tag("tags-a", "Old", "topic");
    const place = thread("tags-a", 4);
    await setTagOnPlaces({
      userId: "tags-a",
      places: [place],
      tagId: t.id,
      state: "on",
    });
    // Our mail rows may be gone after 31 days; the tag is by thread id.
    await prisma.engineMailItem.deleteMany({});
    const later = new Date(Date.now() + 31 * 24 * 60 * 60_000);
    vi.setSystemTime(later);
    try {
      expect(
        (await readPlaceTags("tags-a", [place])).tags[placeKey(place)],
      ).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("a file in two mailboxes is one row with one set of tags", async () => {
    const t = await tag("tags-a", "Shared file", "project");
    const place: TagPlace = { kind: "file", fileId: "sf-a-0" };
    await setTagOnPlaces({
      userId: "tags-a",
      places: [place],
      tagId: t.id,
      state: "on",
    });
    // both copies carry it in the engine
    expect(engine.tagUses.size).toBe(2);
    const read = await readPlaceTags("tags-a", [place]);
    expect(read.tags[placeKey(place)]).toHaveLength(1);
    await setTagOnPlaces({
      userId: "tags-a",
      places: [place],
      tagId: t.id,
      state: "off",
    });
    expect(engine.tagUses.size).toBe(0);
  });

  it("tag, folder and search together (files)", async () => {
    const t = await tag("tags-a", "Filed", "project");
    await prisma.storageFile.update({
      where: { id: "sf-a-0" },
      data: { folderPath: "/inbox-docs" },
    });
    await prisma.storageFile.update({
      where: { id: "sf-a-1" },
      data: { folderPath: "/elsewhere" },
    });
    await setTagOnPlaces({
      userId: "tags-a",
      places: [{ kind: "file", fileId: "sf-a-0" }],
      tagId: t.id,
      state: "on",
    });
    const find = async (extra: Record<string, string>) =>
      (
        await searchStorageFiles({
          userId: "tags-a",
          filters: storageSearchSchema.parse({ tag: t.id, ...extra }),
        })
      ).files.map((f) => f.id);
    expect((await find({})).sort()).toEqual(["sf-a-0", "sf-a-1"]);
    expect(await find({ folder: "/inbox-docs" })).toEqual(["sf-a-0"]);
    expect(await find({ folder: "/inbox-docs", query: "nothing" })).toEqual([]);
    expect(await find({ query: "made-up" })).toHaveLength(2);
  });

  it("the tagged emails: ids of every page, only the person's own", async () => {
    const t = await tag("tags-a", "Mail tag", "topic");
    await setTagOnPlaces({
      userId: "tags-a",
      places: [thread("tags-a", 1), thread("tags-a2", 2)],
      tagId: t.id,
      state: "on",
    });
    const { ids } = await taggedEmailIds("tags-a", t.id);
    expect(ids.sort()).toEqual(["tags-a-m-1", "tags-a2-m-2"]);
    await expect(taggedEmailIds("tags-b", t.id)).rejects.toMatchObject({
      status: 404,
    });
  });

  it("the tagged emails come from every page", async () => {
    await index("tags-a2", 520);
    const t = await tag("tags-a", "Many", "topic");
    const places = Array.from({ length: 520 }, (_, n) => thread("tags-a2", n));
    await applyTagStates({
      userId: "tags-a",
      entries: places.map((place) => ({
        place,
        tagId: t.id,
        state: "on" as const,
      })),
    });
    const { ids, truncated } = await taggedEmailIds("tags-a", t.id);
    expect(ids).toHaveLength(520);
    expect(truncated).toBe(false);
    expect(new Set(ids).size).toBe(520);
  });

  it("the menu: off without the engine or before anything is indexed, on after, and still on when the engine is down", async () => {
    await tag("tags-a", "Menu", "topic");
    await prisma.engineConnection.updateMany({
      data: { lastFullListAt: null },
    });
    expect((await getTagMenu("tags-a")).enabled).toBe(false);
    await prisma.engineConnection.updateMany({
      data: { lastFullListAt: new Date() },
    });
    const on = await getTagMenu("tags-a");
    expect(on.enabled).toBe(true);
    expect(on.tags.map((x) => x.name)).toEqual(["Menu"]);
    engine.down = 503;
    const down = await getTagMenu("tags-a");
    expect(down).toMatchObject({ enabled: true, stale: true, tags: [] });
    engine.down = null;
    settings.ENGINE_URL = undefined;
    expect((await getTagMenu("tags-a")).enabled).toBe(false);
  });

  it("a mailbox the engine has not indexed yet gets no tag request", async () => {
    await tag("tags-a", "Menu", "topic");
    const link = (box: string) =>
      prisma.engineConnection.findFirstOrThrow({
        where: { source: "gmail", sourceRowId: box, retiredAt: null },
      });
    const [indexedLink, freshLink] = [
      await link("tags-a"),
      await link("tags-a2"),
    ];
    for (const l of [indexedLink, freshLink])
      await prisma.engineMailReader.create({
        data: {
          connectionId: l.id,
          after: new Date("2026-01-01"),
          before: new Date(),
          nextReadAt: new Date(),
        },
      });
    await prisma.engineConnection.updateMany({
      data: { lastFullListAt: null },
    });
    await prisma.engineConnection.update({
      where: { id: indexedLink.id },
      data: { lastFullListAt: new Date() },
    });
    const menu = await getTagMenu("tags-a");
    expect(Object.keys(menu.mailAfter)).toEqual(["tags-a"]);
  });

  it("the emails filter leaves out a conversation whose removal waits; a press says whether it settled", async () => {
    const t = await tag("tags-a", "Mail filter", "topic");
    const p = thread("tags-a", 6);
    const sent = await setTagOnPlaces({
      userId: "tags-a",
      places: [p],
      tagId: t.id,
      state: "on",
    });
    expect(sent.settled).toBe(true);
    expect((await taggedEmailIds("tags-a", t.id)).ids).toEqual(["tags-a-m-6"]);
    engine.down = 503;
    const held = await setTagOnPlaces({
      userId: "tags-a",
      places: [p],
      tagId: t.id,
      state: "off",
    });
    engine.down = null;
    expect(held.settled).toBe(false);
    expect((await taggedEmailIds("tags-a", t.id)).ids).toEqual([]);
  });

  it("the files filter agrees with the chips while a press waits", async () => {
    const t = await tag("tags-a", "Waiting filter", "topic");
    const a: TagPlace = { kind: "file", fileId: "sf-a-0" };
    await setTagOnPlaces({
      userId: "tags-a",
      places: [a],
      tagId: t.id,
      state: "on",
    });
    expect(
      (await taggedFileKeys("tags-a", t.id)).flatMap((k) => k.fileIds),
    ).toEqual(["shared-file", "shared-file"]);
    engine.down = 503;
    await setTagOnPlaces({
      userId: "tags-a",
      places: [a],
      tagId: t.id,
      state: "off",
    });
    engine.down = null;
    expect(await taggedFileKeys("tags-a", t.id)).toEqual([]);
  });

  it("a tagged file in a team space the person has left is not listed, also not by the tag filter", async () => {
    const org = await prisma.organization.create({
      data: { name: "Made-up org", slug: "tags-org" },
    });
    await prisma.orgTeam.create({
      data: {
        id: "tags-team",
        organizationId: org.id,
        name: "Made-up team",
        slug: "made-up-team",
        pdsDriveId: "tags-space",
        quotaBytes: 1,
        spaceStatus: "READY",
      },
    });
    const member = await prisma.member.create({
      data: { organizationId: org.id, emailAccountId: "tags-a" },
    });
    await prisma.orgTeamMember.create({
      data: { teamId: "tags-team", memberId: member.id },
    });
    await prisma.storageFile.create({
      data: {
        id: "sf-space",
        connectionKey: "raven:tags-a",
        fileId: "space-file",
        name: "Made-up space file",
        source: "raven_drive",
        spaceId: "tags-space",
        emailAccountId: "tags-a",
      },
    });
    await prisma.storageSyncState.create({
      data: {
        source: "raven_drive",
        connectionKey: "raven:tags-a",
        emailAccountId: "tags-a",
      },
    });
    const link = await ensureEngineConnection({
      source: "raven_drive",
      sourceRowId: "tags-a",
    });
    if (!link) throw new Error("no link");
    await ingest({
      person_id: link.personId,
      org_id: link.orgId,
      connection_id: link.connectionId,
      source: "raven_drive",
      epoch: link.epoch,
      batch_id: "space-batch",
      items: [
        {
          item_id: "space-file",
          kind: "file",
          version: 1,
          op: "upsert",
          title: "Made-up space file",
        },
      ],
    });
    const t = await tag("tags-a", "Space tag", "project");
    await setTagOnPlaces({
      userId: "tags-a",
      places: [{ kind: "file", fileId: "sf-space" }],
      tagId: t.id,
      state: "on",
    });
    const find = async () =>
      (
        await searchStorageFiles({
          userId: "tags-a",
          filters: storageSearchSchema.parse({ tag: t.id }),
        })
      ).files.map((f) => f.id);
    expect(await find()).toContain("sf-space");

    await prisma.orgTeamMember.deleteMany({ where: { teamId: "tags-team" } });
    expect(await find()).not.toContain("sf-space");
    expect(
      (await taggedFileKeys("tags-a", t.id)).flatMap((k) => k.fileIds),
    ).not.toContain("space-file");
  });

  it("a drive the engine has not indexed yet gets no tag request from Files", async () => {
    await tag("tags-a", "Fresh drive", "topic");
    const link = (source: string, row: string) =>
      prisma.engineConnection.findFirstOrThrow({
        where: { source, sourceRowId: row, retiredAt: null },
      });
    const [indexedMail, indexedDrive, freshDrive] = [
      await link("gmail", "tags-a"),
      await link("google_drive", "drive-a1"),
      await link("google_drive", "drive-a2"),
    ];
    await prisma.engineConnection.update({
      where: { id: freshDrive.id },
      data: { lastFullListAt: null },
    });
    engine.requests.length = 0;
    const places: TagPlace[] = [
      { kind: "file", fileId: "sf-a-0" },
      { kind: "file", fileId: "sf-a-1" },
      thread("tags-a", 1),
    ];
    const read = await readPlaceTags("tags-a", places);
    expect(read.enabled).toBe(true);
    const asked = engine.requests
      .filter((r) => r.path === "/v1/tags/read")
      .flatMap((r) => [...(r.body.items ?? []), ...(r.body.threads ?? [])])
      .map((i: { connection_id: string }) => i.connection_id);
    expect(asked).toContain(indexedDrive.id);
    expect(asked).toContain(indexedMail.id);
    expect(asked).not.toContain(freshDrive.id);
  });

  it("filter fails: no unfiltered list", async () => {
    const t = await tag("tags-a", "Fails", "project");
    engine.down = 503;
    await expect(
      searchStorageFiles({
        userId: "tags-a",
        filters: storageSearchSchema.parse({ tag: t.id }),
      }),
    ).rejects.toMatchObject({ status: 503 });
    await expect(taggedEmailIds("tags-a", t.id)).rejects.toMatchObject({
      status: 503,
    });
  });

  it("no tag name, title or address in a log line", async () => {
    const t = await tag("tags-a", "Very Secret Name", "legal");
    engine.down = 503;
    await setTagOnPlaces({
      userId: "tags-a",
      places: [thread("tags-a", 1)],
      tagId: t.id,
      state: "on",
    });
    await sendDueTagChanges(new Date(Date.now() + 2 * 60 * 60_000));
    const text = logged.join("\n");
    // something was logged, and none of it names a tag, a title or an address
    expect(text).toContain("Tag change not sent");
    expect(text).not.toContain("Very Secret Name");
    expect(text).not.toContain("Made-up title");
    expect(text).not.toContain("example.invalid");
  });
});

async function tag(
  userId: string,
  name: string,
  kind: "project" | "legal" | "company" | "topic",
) {
  await seedPerson(userId);
  const created = await createTagOnPlaces({ userId, name, kind, places: [] });
  return created!.tag;
}

async function seedPerson(userId: string) {
  const connection = await ensureEngineConnection({
    source: "gmail",
    sourceRowId: userId,
  });
  return connection;
}

function rows() {
  return prisma.engineTagChange.count();
}

// Made-up emails, threads thread-0..n, in the engine of the fake.
async function index(box: string, count: number, start = 0) {
  const link = await ensureEngineConnection({
    source: "gmail",
    sourceRowId: box,
  });
  if (!link) throw new Error("no link");
  await ingest({
    person_id: link.personId,
    org_id: link.orgId,
    connection_id: link.connectionId,
    source: "gmail",
    epoch: link.epoch,
    batch_id: `batch-${box}-${start}-${count}`,
    items: Array.from({ length: count }, (_, i) => ({
      item_id: `${box}-m-${start + i}`,
      kind: "email" as const,
      version: 1,
      op: "upsert" as const,
      title: `Made-up title ${start + i}`,
      container: { thread: `thread-${start + i}` },
      links: { provider_thread_id: `thread-${start + i}` },
    })),
  });
  if (box === "tags-a") {
    for (const drive of ["drive-a1", "drive-a2"]) {
      const f = await ensureEngineConnection({
        source: "google_drive",
        sourceRowId: drive,
      });
      if (!f) continue;
      await ingest({
        person_id: f.personId,
        org_id: f.orgId,
        connection_id: f.connectionId,
        source: "google_drive",
        epoch: f.epoch,
        batch_id: `files-${drive}-${start}`,
        items: [
          {
            item_id: "shared-file",
            kind: "file",
            version: 1,
            op: "upsert",
            title: "Made-up file",
          },
        ],
      });
    }
  }
}

async function seed() {
  for (const id of users) {
    await prisma.user.create({ data: { id, email: `${id}@example.invalid` } });
  }
  for (const box of mailboxes) {
    const userId = box === "tags-b" ? "tags-b" : "tags-a";
    const account = await prisma.account.create({
      data: { userId, provider: "google", providerAccountId: `${box}-google` },
    });
    await prisma.emailAccount.create({
      data: {
        id: box,
        email: `${box}@example.invalid`,
        userId,
        accountId: account.id,
      },
    });
  }
  for (const [drive, box] of [
    ["drive-a1", "tags-a"],
    ["drive-a2", "tags-a2"],
  ]) {
    await prisma.driveConnection.create({
      data: {
        id: drive,
        provider: "google",
        email: `${drive}@example.invalid`,
        emailAccountId: box,
      },
    });
    await prisma.storageFile.create({
      data: {
        id: drive === "drive-a1" ? "sf-a-0" : "sf-a-1",
        connectionKey: drive,
        fileId: "shared-file",
        name: "Made-up file",
        source: "google",
        emailAccountId: box,
        driveConnectionId: drive,
      },
    });
  }
}

async function cleanup() {
  await prisma.engineTagChange.deleteMany({});
  await prisma.engineConnection
    .deleteMany({ where: { person: undefined } as never })
    .catch(() => null);
  await prisma.engineMailItem.deleteMany({});
  await prisma.engineOutbox.deleteMany({});
  await prisma.engineConnection.deleteMany({});
  await prisma.enginePerson.deleteMany({ where: { userId: { in: users } } });
  await prisma.storageFile.deleteMany({
    where: { emailAccountId: { in: mailboxes } },
  });
  await prisma.driveConnection.deleteMany({
    where: { emailAccountId: { in: mailboxes } },
  });
  await prisma.orgTeam.deleteMany({ where: { id: "tags-team" } });
  await prisma.member.deleteMany({
    where: { emailAccountId: { in: mailboxes } },
  });
  await prisma.organization.deleteMany({ where: { slug: "tags-org" } });
  await prisma.storageSyncState.deleteMany({
    where: { connectionKey: "raven:tags-a" },
  });
  await prisma.emailAccount.deleteMany({ where: { id: { in: mailboxes } } });
  await prisma.account.deleteMany({ where: { userId: { in: users } } });
  await prisma.user.deleteMany({ where: { id: { in: users } } });
}

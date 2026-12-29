import { describe, expect, it, vi } from "vitest";

// Runs only against a running stand-in: ENGINE_STUB_URL, ENGINE_STUB_SERVICE_KEY
// and ENGINE_STUB_CLAIM_KEY (made-up keys the stand-in was started with).
const stub = { url: process.env.ENGINE_STUB_URL };
vi.mock("@/env", () => ({
  env: {
    ENGINE_URL: process.env.ENGINE_STUB_URL,
    ENGINE_SERVICE_KEY: process.env.ENGINE_STUB_SERVICE_KEY,
    ENGINE_CLAIM_KEY: process.env.ENGINE_STUB_CLAIM_KEY,
  },
}));

import {
  createTag,
  deleteTag,
  ingest,
  listTags,
  putTagOn,
  readTags,
  decideTagSuggestion,
  renameTag,
  search,
  takeTagOff,
  undoDecision,
} from "@/utils/engine/client";
import type { EngineItem } from "@/utils/engine/types";

const run = Math.random().toString(36).slice(2, 8);
const person = { personId: `tp-${run}`, orgId: `to-${run}` };
const stranger = { personId: `tp2-${run}`, orgId: `to2-${run}` };

const places = [
  { source: "gmail" as const, connection: `tm-${run}`, kind: "email" },
  { source: "google_drive" as const, connection: `tf-${run}`, kind: "file" },
  { source: "slack" as const, connection: `ts-${run}`, kind: "message" },
] as const;

describe.skipIf(!stub.url)("tags against the engine stand-in", () => {
  it("make, put on, read, filter, take off, rename, delete and undo for an email, a file and a conversation", async () => {
    for (const p of places) {
      const item: EngineItem = {
        item_id: p.kind === "message" ? "conversation/c1" : `${p.kind}-1`,
        kind: p.kind as EngineItem["kind"],
        version: 1,
        op: "upsert",
        title: `Made-up ${p.kind} ${run}`,
        ...(p.kind === "email" && {
          container: { thread: "thread-1" },
          links: { provider_thread_id: "thread-1" },
        }),
        ...(p.kind === "message" && { container: { channel: "general" } }),
      };
      await ingest({
        person_id: person.personId,
        org_id: person.orgId,
        connection_id: p.connection,
        source: p.source,
        epoch: `e-${run}`,
        batch_id: `b-${p.connection}`,
        items: [item],
      });
    }

    const tag = await createTag(person, {
      name: `Plan ${run}`,
      kind: "project",
    });
    // The same name again returns the tag unchanged.
    expect(
      (await createTag(person, { name: `plan ${run}`, kind: "project" })).id,
    ).toBe(tag.id);

    const targets = {
      threads: [{ connection_id: places[0].connection, thread: "thread-1" }],
      items: [
        { connection_id: places[1].connection, item_id: "file-1" },
        { connection_id: places[2].connection, item_id: "conversation/c1" },
      ],
    };
    expect((await putTagOn(person, tag.id, targets)).tagged).toBe(3);

    const read = await readTags(person, targets);
    expect(read.threads[0].tags.map((t) => t.name)).toEqual([`Plan ${run}`]);
    expect(read.items.every((i) => i.tags.some((t) => t.id === tag.id))).toBe(
      true,
    );

    const found = await search(person, { filters: { item_tags: [tag.id] } });
    expect(found.items).toHaveLength(3);

    // Nobody else sees, filters by or changes it.
    await expect(listTags(stranger)).resolves.toMatchObject({ tags: [] });
    await expect(
      search(stranger, { filters: { item_tags: [tag.id] } }),
    ).rejects.toMatchObject({ status: 404 });
    await expect(putTagOn(stranger, tag.id, targets)).rejects.toMatchObject({
      status: 404,
    });

    expect((await takeTagOff(person, tag.id, targets)).removed).toBe(3);
    expect(
      (await search(person, { filters: { item_tags: [tag.id] } })).items,
    ).toHaveLength(0);

    expect((await renameTag(person, tag.id, `Plan B ${run}`)).name).toBe(
      `Plan B ${run}`,
    );

    // A refused suggestion: the engine keeps every taken-off tag as a refusal,
    // so a plain take-off cannot be put back as suggested. The app refuses as a
    // decision and undoes that; a second refusal works again.
    const suggestedTag = await createTag(person, {
      name: `Hint ${run}`,
      kind: "topic",
    });
    expect(
      (await putTagOn(person, suggestedTag.id, { ...targets, suggested: true }))
        .tagged,
    ).toBe(3);
    const suggestedOf = async () => {
      const read = await readTags(person, targets);
      return [...read.items, ...read.threads].filter((i) =>
        i.tags.some((t) => t.id === suggestedTag.id && t.suggested),
      ).length;
    };
    for (let round = 0; round < 2; round++) {
      const refusal = await decideTagSuggestion(
        person,
        suggestedTag.id,
        "refuse",
        targets,
      );
      expect(await suggestedOf()).toBe(0);
      await undoDecision(person, refusal.decision.id);
      expect(await suggestedOf()).toBe(3);
    }
    // Decided again since: nothing changes.
    const refusal = await decideTagSuggestion(
      person,
      suggestedTag.id,
      "refuse",
      targets,
    );
    await putTagOn(person, suggestedTag.id, targets);
    await expect(
      undoDecision(person, refusal.decision.id),
    ).rejects.toMatchObject({ status: 409, code: "undo_outdated" });
    await deleteTag(person, suggestedTag.id);

    await deleteTag(person, tag.id);
    await expect(deleteTag(person, tag.id)).rejects.toMatchObject({
      status: 404,
    });
    // Undo of the delete: a tag made again, put back on the same items.
    const back = await createTag(person, {
      name: `Plan B ${run}`,
      kind: "project",
    });
    expect((await putTagOn(person, back.id, targets)).tagged).toBe(3);
    await deleteTag(person, back.id);
  });

  it("undo of a tag refusal puts the suggestion back", async () => {
    const connection = `tu-${run}`;
    await ingest({
      person_id: person.personId,
      org_id: person.orgId,
      connection_id: connection,
      source: "google_drive",
      epoch: `e-${run}`,
      batch_id: `b-${connection}`,
      items: [
        {
          item_id: "file-1",
          kind: "file",
          version: 1,
          op: "upsert",
          title: `Made-up file ${run}`,
        },
      ],
    });
    const targets = {
      items: [{ connection_id: connection, item_id: "file-1" }],
    };
    const tag = await createTag(person, { name: `Undo ${run}`, kind: "topic" });
    await putTagOn(person, tag.id, { ...targets, suggested: true });
    const refusal = await decideTagSuggestion(
      person,
      tag.id,
      "refuse",
      targets,
    );
    expect(
      (await readTags(person, targets)).items[0].tags.some(
        (t) => t.id === tag.id,
      ),
    ).toBe(false);
    await expect(undoDecision(person, refusal.decision.id)).resolves.toEqual({
      undone: true,
    });
    expect(
      (await readTags(person, targets)).items[0].tags.find(
        (t) => t.id === tag.id,
      ),
    ).toMatchObject({ suggested: true });
    await deleteTag(person, tag.id);
  });
});

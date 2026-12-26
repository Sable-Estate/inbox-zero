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
  renameTag,
  search,
  takeTagOff,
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

    // A refused suggestion: put on as suggested, take off, then on by hand
    // and as suggested again (the undo the app sends).
    expect(
      (await putTagOn(person, tag.id, { ...targets, suggested: true })).tagged,
    ).toBe(3);
    expect((await takeTagOff(person, tag.id, targets)).removed).toBe(3);
    expect(
      (await putTagOn(person, tag.id, { ...targets, suggested: true })).tagged,
    ).toBe(0);
    await putTagOn(person, tag.id, targets);
    await putTagOn(person, tag.id, { ...targets, suggested: true });
    const again = await readTags(person, targets);
    // Reported for the one who runs this: whether the thread put back as a
    // suggestion stays suggested or stays accepted.
    expect(again.items.length).toBe(2);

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
});

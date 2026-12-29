import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

// Runs only against a running stand-in: ENGINE_STUB_URL, ENGINE_STUB_SERVICE_KEY
// and ENGINE_STUB_CLAIM_KEY (made-up keys the stand-in was started with).
const stub = {
  url: process.env.ENGINE_STUB_URL,
  serviceKey: process.env.ENGINE_STUB_SERVICE_KEY,
  claimKey: process.env.ENGINE_STUB_CLAIM_KEY,
};
vi.mock("@/env", () => ({
  env: {
    ENGINE_URL: process.env.ENGINE_STUB_URL,
    ENGINE_SERVICE_KEY: process.env.ENGINE_STUB_SERVICE_KEY,
    ENGINE_CLAIM_KEY: process.env.ENGINE_STUB_CLAIM_KEY,
  },
}));

import {
  feedHealth,
  ingest,
  reconcile,
  removeConnection,
  removePerson,
  search,
} from "@/utils/engine/client";
import type { EngineItem } from "@/utils/engine/types";

const run = Math.random().toString(36).slice(2, 8);
const person = { personId: `p-${run}`, orgId: `o-${run}` };
const other = { personId: `p2-${run}`, orgId: `o2-${run}` };
const connectionId = `c-${run}`;
const epoch = `e-${run}`;

describe.skipIf(!stub.url)("against the engine stand-in", () => {
  beforeAll(() => expect(stub.serviceKey && stub.claimKey).toBeTruthy());
  afterAll(() => undefined);

  const base = {
    person_id: person.personId,
    org_id: person.orgId,
    connection_id: connectionId,
    source: "gmail" as const,
    epoch,
  };
  const items = Array.from(
    { length: 250 },
    (_, i): EngineItem => ({
      item_id: `m-${i}`,
      kind: "email",
      version: 1,
      op: "upsert",
      title: `Made-up subject n${String(i).padStart(3, "0")} ${run}`,
    }),
  );

  it("sends 250 items, finds one, updates one, deletes one, lists, removes", async () => {
    // How the engine names a person and a connection it has never seen; the
    // full list introduces the connection on these answers.
    const unknown = (id: string) =>
      reconcile(person, {
        connection_id: id,
        epoch,
        reconcile_id: `r0-${run}`,
        page: 0,
        final: true,
        items: [],
      }).catch((error) => error);
    expect(await unknown(connectionId)).toMatchObject({
      status: 403,
      code: "person_forbidden",
    });
    for (let i = 0; i < 250; i += 100) {
      await ingest({
        ...base,
        batch_id: `b-${run}-${i}`,
        items: items.slice(i, i + 100),
      });
    }
    expect(await unknown(`none-${run}`)).toMatchObject({
      status: 403,
      code: "connection_forbidden",
    });
    const found = await search(person, { query: `n007 ${run}` });
    expect(found.items.map((i) => i.item_id)).toEqual(["m-7"]);

    await ingest({
      ...base,
      batch_id: `b-${run}-upd`,
      items: [{ ...items[7], version: 2, title: `Renamed ${run}` }],
    });
    expect(
      (await search(person, { query: `renamed ${run}` })).items,
    ).toHaveLength(1);

    await ingest({
      ...base,
      batch_id: `b-${run}-del`,
      items: [{ item_id: "m-8", kind: "email", version: 2, op: "delete" }],
    });
    expect((await search(person, { query: `n008 ${run}` })).items).toHaveLength(
      0,
    );

    await ingest({
      ...base,
      person_id: other.personId,
      org_id: other.orgId,
      connection_id: `c2-${run}`,
      epoch: `e2-${run}`,
      batch_id: `b2-${run}`,
      items: [
        {
          item_id: "x-1",
          kind: "email",
          version: 1,
          op: "upsert",
          title: `Other ${run}`,
        },
      ],
    });
    expect((await search(other, { query: `other ${run}` })).items).toHaveLength(
      1,
    );
    expect((await search(other, { query: `n007 ${run}` })).items).toHaveLength(
      0,
    );

    // the engine lacks m-9 and m-extra; the list names m-9 and a new m-new
    await ingest({
      ...base,
      batch_id: `b-${run}-del9`,
      items: [{ item_id: "m-9", kind: "email", version: 2, op: "delete" }],
    });
    const listed = [
      ...items
        .filter((i) => !["m-8", "m-9"].includes(i.item_id))
        .map((i) => ({
          item_id: i.item_id,
          version: i.item_id === "m-7" ? 2 : 1,
        })),
      { item_id: "m-new", version: 1 },
    ];
    const answer = await reconcile(person, {
      connection_id: connectionId,
      epoch,
      reconcile_id: `r-${run}`,
      page: 0,
      final: true,
      items: listed,
    });
    expect(answer.missing).toEqual(["m-new"]);
    await ingest({
      ...base,
      batch_id: `b-${run}-new`,
      items: [
        {
          item_id: "m-new",
          kind: "email",
          version: 1,
          op: "upsert",
          title: `New ${run}`,
        },
      ],
    });
    expect((await search(person, { query: `new ${run}` })).items).toHaveLength(
      1,
    );

    expect(await feedHealth(person)).toHaveProperty("connections");

    await removeConnection(person, connectionId);
    expect((await search(person, { query: run })).items).toHaveLength(0);
    await removePerson(person);
    await removePerson(other);
  });
});

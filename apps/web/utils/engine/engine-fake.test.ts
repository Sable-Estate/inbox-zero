import { describe, expect, it, vi } from "vitest";
import { FakeEngine } from "@/__tests__/helpers/engine-fake";
import { fakeContact } from "@/__tests__/helpers/engine-fake-books";
import { createEngineClaim } from "@/utils/engine/claim";

const settings = vi.hoisted(() => ({
  ENGINE_URL: "http://engine.invalid" as string | undefined,
  ENGINE_SERVICE_KEY: "made-up-service-key",
  ENGINE_CLAIM_KEY: "made-up-claim-key-of-32-characters!!",
}));
vi.mock("@/env", () => ({ env: settings }));

const subject = { personId: "person-a", orgId: "org-1" };

function post(engine: FakeEngine, path: string, body?: unknown) {
  return engine.fetch(`http://engine.invalid${path}`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${settings.ENGINE_SERVICE_KEY}`,
      "x-user-claim": createEngineClaim({
        subject,
        key: settings.ENGINE_CLAIM_KEY,
      }),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

describe("the fake engine is as strict as the engine", () => {
  it("throws, and fails the test, on a field the engine does not know", async () => {
    const engine = new FakeEngine();
    const routes: [string, object][] = [
      ["/v1/contacts", { query: "mia" }],
      ["/v1/timeline", { contact: "c1", extra: 1 }],
      ["/v1/decisions", { kind: "linkedin", address: "x" }],
      ["/v1/decisions", { kind: "linkedin", tag_id: "t1" }],
      [
        "/v1/decisions",
        { kind: "tag", action: "refuse", tag_id: "t1", contact: "c1" },
      ],
      [
        "/v1/decisions",
        {
          kind: "tag",
          action: "refuse",
          tag_id: "t1",
          items: [{ connection_id: "c", item_id: "i", thread: "t" }],
        },
      ],
      [
        "/v1/decisions",
        {
          kind: "tag",
          action: "refuse",
          tag_id: "t1",
          threads: [{ connection_id: "c", thread: "t", item_id: "i" }],
        },
      ],
      [
        "/v1/contact-links",
        {
          links: [
            {
              connection_id: "c",
              item_id: "i",
              address: "a@example.invalid",
              linkedin: "https://www.linkedin.com/in/x",
              note: 1,
            },
          ],
        },
      ],
      ["/v1/search", { query: "a", filters: { person: "x" } }],
      ["/v1/subjects", { name: "a", type: "project", note: "x" }],
      ["/v1/tags", { name: "a", kind: "topic", colour: "red" }],
      [
        "/v1/reconcile",
        { connection_id: "c", items: [{ item_id: "i", x: 1 }] },
      ],
    ];
    for (const [path, body] of routes)
      await expect(post(engine, path, body)).rejects.toThrow(path);
    expect(engine.unknownFields).toHaveLength(routes.length);
    // The check after each test would fail on these; clear them here.
    engine.unknownFields = [];
  });

  it("answers 400 to more than 500 items or 500 threads in a decision", async () => {
    const engine = new FakeEngine();
    engine.decisionsOn = true;
    const made = await post(engine, "/v1/tags", { name: "a", kind: "topic" });
    const tagId = (await made.json()).id;
    const many = (n: number, key: string) =>
      Array.from({ length: n }, (_, i) => ({
        connection_id: "c",
        [key]: `r${i}`,
      }));
    for (const lists of [
      { items: many(501, "item_id") },
      { threads: many(501, "thread") },
    ]) {
      const answer = await post(engine, "/v1/decisions", {
        kind: "tag",
        action: "refuse",
        tag_id: tagId,
        ...lists,
      });
      expect(answer.status).toBe(400);
      expect((await answer.json()).error.code).toBe("invalid_request");
    }
  });

  it("answers an undo of a LinkedIn decision that a later one followed with 409 undo_outdated", async () => {
    const engine = new FakeEngine();
    engine.people.contacts.set("person-a", [
      fakeContact({ id: "c1", addresses: ["mia@example.invalid"] }),
    ]);
    const decide = async (action: string, name: string) =>
      (
        await (
          await post(engine, "/v1/decisions", {
            kind: "linkedin",
            action,
            contact: "c1",
            url: `https://www.linkedin.com/in/${name}`,
          })
        ).json()
      ).decision.id as string;
    const first = await decide("set", "mia-one");
    const second = await decide("set", "mia-two");
    const outdated = await post(engine, `/v1/decisions/${first}/undo`, {});
    expect(outdated.status).toBe(409);
    expect((await outdated.json()).error.code).toBe("undo_outdated");
    expect(engine.people.contacts.get("person-a")![0].linkedin?.url).toContain(
      "mia-two",
    );
    expect(
      (await post(engine, `/v1/decisions/${second}/undo`, {})).status,
    ).toBe(200);
  });

  it("answers 400 to an undo without a body", async () => {
    const engine = new FakeEngine();
    const answer = await post(engine, "/v1/decisions/d1/undo");
    expect(answer.status).toBe(400);
    expect((await answer.json()).error.code).toBe("invalid_json");
  });

  it("answers contacts as the engine does", async () => {
    const engine = new FakeEngine();
    engine.people.contacts.set("person-a", [
      fakeContact({
        id: "c1",
        name: "Mia Made-Up",
        addresses: ["mia@one.example", "Mia@Two.example"],
      }),
    ]);
    const byWord = await (
      await post(engine, "/v1/contacts", { words: "made-up" })
    ).json();
    expect(byWord.next_cursor).toBeNull();
    expect(byWord.contacts[0]).not.toHaveProperty("address");
    expect(byWord.contacts[0].addresses).toHaveLength(2);
    const byAddress = await (
      await post(engine, "/v1/contacts", { address: "MIA@TWO.EXAMPLE" })
    ).json();
    expect(byAddress.contacts).toHaveLength(1);
  });
});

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

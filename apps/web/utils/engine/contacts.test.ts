import { beforeEach, describe, expect, it, vi } from "vitest";
import prisma from "@/utils/__mocks__/prisma";
import { FakeEngine } from "@/__tests__/helpers/engine-fake";
import {
  fakeContact,
  type FakeContact,
} from "@/__tests__/helpers/engine-fake-books";

const settings = vi.hoisted(() => ({
  ENGINE_URL: "http://engine.invalid" as string | undefined,
  ENGINE_SERVICE_KEY: "made-up-service-key",
  ENGINE_CLAIM_KEY: "made-up-claim-key-of-32-characters!!",
}));
vi.mock("@/env", () => ({ env: settings }));
vi.mock("@/utils/prisma");

import {
  lookupContactLinkedin,
  suggestEngineContacts,
  isMe,
} from "@/utils/engine/contacts";

let engine: FakeEngine;

const contact = (over: Partial<FakeContact> & { id: string }): FakeContact =>
  fakeContact({
    addresses: [`${over.id}@example.invalid`],
    name: `Name ${over.id}`,
    item_count: 3,
    newest_date: "2026-12-01T10:00:00Z",
    ...over,
  });

describe("engine contacts", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    settings.ENGINE_URL = "http://engine.invalid";
    engine = new FakeEngine();
    vi.stubGlobal("fetch", engine.fetch);
    prisma.emailAccount.findMany.mockResolvedValue([]);
    prisma.enginePerson.findFirst.mockImplementation((async ({
      where,
    }: {
      where: { userId: string };
    }) => ({ id: `person-of-${where.userId}`, orgId: "org-1" })) as never);
    engine.people.contacts.set("person-of-user-a", [
      contact({
        id: "mia-saved",
        saved: true,
        item_count: 0,
        newest_date: null,
      }),
      contact({ id: "mia-other" }),
      contact({ id: "mia-written", written_to: true }),
      contact({ id: "mia-auto", automatic: true, written_to: true }),
      contact({ id: "mia-me", me: true, written_to: true }),
      contact({ id: "mia-written-saved", written_to: true, saved: true }),
    ]);
    engine.people.contacts.set("person-of-user-b", [
      contact({ id: "mia-of-b", written_to: true }),
    ]);
  });

  it("suggestions: order, no automatic sender, no me", async () => {
    const found = await suggestEngineContacts({
      userId: "user-a",
      query: "mia",
    });
    expect(found.map((c) => c.emailAddress)).toEqual([
      "mia-written@example.invalid",
      "mia-written-saved@example.invalid",
      "mia-saved@example.invalid",
      "mia-other@example.invalid",
    ]);
  });

  it("one line for each address of a contact, each address once", async () => {
    engine.people.contacts.set("person-of-user-a", [
      contact({
        id: "dana",
        name: "Dana Made-Up",
        addresses: ["dana@one.example", "Dana@Two.example"],
        written_to: true,
      }),
      contact({
        id: "dana-again",
        name: "Dana Made-Up",
        addresses: ["DANA@one.example", "dana@three.example"],
      }),
    ]);
    const found = await suggestEngineContacts({
      userId: "user-a",
      query: "dana",
    });
    expect(found).toEqual([
      { emailAddress: "dana@one.example", name: "Dana Made-Up" },
      { emailAddress: "Dana@Two.example", name: "Dana Made-Up" },
      { emailAddress: "dana@three.example", name: "Dana Made-Up" },
    ]);
    expect(engine.requests.at(-1)?.body).toEqual({ words: "dana", limit: 20 });
  });

  it("a foreign mailbox id gives nothing: the person is the signed-in user's", async () => {
    const found = await suggestEngineContacts({
      userId: "user-b",
      query: "mia",
    });
    expect(found.map((c) => c.emailAddress)).toEqual([
      "mia-of-b@example.invalid",
    ]);
    expect(new Set(engine.requests.map((r) => r.person))).toEqual(
      new Set(["person-of-user-b"]),
    );
    // not known to the engine: nothing
    prisma.enginePerson.findFirst.mockResolvedValue(null as never);
    expect(
      await suggestEngineContacts({ userId: "user-c", query: "mia" }),
    ).toEqual([]);
    expect(
      await lookupContactLinkedin({
        userId: "user-c",
        addresses: ["mia-written@example.invalid"],
      }),
    ).toEqual({});
  });

  it("LinkedIn lines: your own second mailbox is no contact, in any capitals; another user's mailbox is", async () => {
    const linkedin = (name: string) => ({
      url: `https://www.linkedin.com/in/${name}`,
      from: "signature" as const,
    });
    engine.people.contacts
      .get("person-of-user-a")
      ?.push(
        contact({ id: "mia-second", linkedin: linkedin("mia-second") }),
        contact({ id: "mia-of-b-box", linkedin: linkedin("mia-of-b-box") }),
      );
    prisma.emailAccount.findMany.mockImplementation((async ({
      where,
    }: {
      where: { userId: string };
    }) =>
      where.userId === "user-a"
        ? [{ email: "Mia-Second@Example.invalid" }]
        : [{ email: "mia-of-b-box@example.invalid" }]) as never);

    const found = await lookupContactLinkedin({
      userId: "user-a",
      addresses: ["mia-second@example.invalid", "mia-of-b-box@example.invalid"],
    });

    expect(Object.keys(found)).toEqual(["mia-of-b-box@example.invalid"]);
    expect(prisma.emailAccount.findMany).toHaveBeenCalledTimes(1);
  });

  it("engine slow or off: nothing, and no wait", async () => {
    // An engine that answers after a minute; the suggestions give up long
    // before, and only a wait for the answer reaches the 30 second stop.
    engine.slowMs = 60_000;
    const started = Date.now();
    expect(
      await suggestEngineContacts({ userId: "user-a", query: "mia" }),
    ).toEqual([]);
    expect(Date.now() - started).toBeLessThan(30_000);
    engine.slowMs = 0;
    engine.down = 503;
    expect(
      await suggestEngineContacts({ userId: "user-a", query: "mia" }),
    ).toEqual([]);
    engine.down = null;
    engine.requests = [];
    settings.ENGINE_URL = undefined;
    expect(
      await suggestEngineContacts({ userId: "user-a", query: "mia" }),
    ).toEqual([]);
    expect(engine.requests).toHaveLength(0);
  }, 90_000);

  it("an empty or very long query asks nothing", async () => {
    expect(
      await suggestEngineContacts({ userId: "user-a", query: "  " }),
    ).toEqual([]);
    expect(
      await suggestEngineContacts({ userId: "user-a", query: "x".repeat(101) }),
    ).toEqual([]);
    expect(engine.requests).toHaveLength(0);
  });

  it("finds the LinkedIn address by exact address, any capitals", async () => {
    engine.people.contacts.get("person-of-user-a")![1].linkedin = {
      url: "https://www.linkedin.com/in/mia-other",
      from: "signature",
    };
    const found = await lookupContactLinkedin({
      userId: "user-a",
      addresses: ["Mia-Other@Example.invalid", "unknown@example.invalid"],
    });
    expect(found).toEqual({
      "mia-other@example.invalid": {
        contactId: "mia-other",
        linkedin: {
          url: "https://www.linkedin.com/in/mia-other",
          from: "signature",
        },
      },
    });
    expect(engine.requests.map((r) => r.body)).toContainEqual({
      address: "mia-other@example.invalid",
    });
  });
});

describe("isMe", () => {
  const own = new Set(["me@example.invalid", "me2@example.invalid"]);

  it("is me for a contact whose only address is one of mine", () => {
    expect(isMe({ me: false, addresses: ["Me2@example.invalid"] }, own)).toBe(
      true,
    );
  });

  it("is me for a joined contact only when every address is mine", () => {
    expect(
      isMe(
        { me: false, addresses: ["me@example.invalid", "me2@example.invalid"] },
        own,
      ),
    ).toBe(true);
    expect(
      isMe(
        { me: true, addresses: ["me@example.invalid", "dana@example.invalid"] },
        own,
      ),
    ).toBe(false);
  });
});

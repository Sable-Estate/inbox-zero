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
  fakeContact,
  type FakeContact,
} from "@/__tests__/helpers/engine-fake-books";
import { forgetAddressBookSupport } from "@/utils/engine/address-books/support";
import {
  REREAD_AFTER_MS,
  runSignatureLinks,
} from "@/utils/engine/address-books/signature-links";
import type {
  MailBody,
  ReadMailBody,
} from "@/utils/engine/address-books/signature-mail";
import { ensureEngineConnection } from "@/utils/engine/identity";
import type { RunClock } from "@/utils/engine/run-clock";

const DAY = 24 * 60 * 60 * 1000;
const users = ["engine-sl-a", "engine-sl-b"];
let engine: FakeEngine;
let time: number;
let reads: string[];
let bodies: Map<string, MailBody | Error>;
let logged: string[];
let connectionId: string;
let personId: string;

vi.setConfig({ testTimeout: 60_000 });

const mia = "https://www.linkedin.com/in/mia-made-up";
const signed = (url = mia): MailBody => ({
  html: `<div>Yes.</div><div class="gmail_signature"><a href="${url}">in</a></div>`,
  list: false,
});

describe.skipIf(!process.env.RUN_DB_TESTS)("LinkedIn from signatures", () => {
  beforeEach(async () => {
    await cleanup();
    settings.ENGINE_URL = "http://engine.invalid";
    engine = new FakeEngine();
    vi.stubGlobal("fetch", engine.fetch);
    forgetAddressBookSupport();
    logged = [];
    for (const level of ["log", "error", "warn"] as const) {
      vi.spyOn(console, level).mockImplementation((...args) => {
        logged.push(args.join(" "));
      });
    }
    time = new Date("2026-12-26T10:00:00Z").getTime();
    reads = [];
    bodies = new Map();
    for (const id of users) await seedUser(id);
    const link = await ensureEngineConnection({
      source: "gmail",
      sourceRowId: users[0],
      now: new Date(time),
    });
    connectionId = link!.connectionId;
    personId = link!.personId;
    await engine.fetch("http://engine.invalid/v1/ingest", {
      method: "POST",
      headers: { authorization: "Bearer made-up-service-key" },
      body: JSON.stringify({
        person_id: link!.personId,
        org_id: link!.orgId,
        connection_id: link!.connectionId,
        source: "gmail",
        epoch: link!.epoch,
        batch_id: "intro",
        items: [],
      }),
    });
    engine.people.contacts.set(personId, [
      contact("mia", { written_to: true }),
    ]);
    engine.people.timeline.set("mia", [
      { connection_id: connectionId, item_id: "to-1", direction: "to" },
      {
        connection_id: connectionId,
        item_id: "shared-1",
        direction: "from",
        shared: true,
      },
      { connection_id: connectionId, item_id: "from-2", direction: "from" },
      { connection_id: connectionId, item_id: "from-1", direction: "from" },
    ]);
    bodies.set("from-2", signed());
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });
  afterAll(cleanup);

  it("reads the newest email of theirs, once, and sends the one address found", async () => {
    await run();
    expect(reads).toEqual(["from-2"]);
    expect(engine.books.links).toEqual([
      {
        connection_id: connectionId,
        item_id: "from-2",
        address: "mia@example.invalid",
        linkedin: mia,
      },
    ]);
    expect(logged.join("\n")).not.toMatch(/example\.invalid|linkedin/);
  });

  it("sends the address the read email came from, among several", async () => {
    const two = ["mia@example.invalid", "mia.work@example.invalid"];
    engine.people.contacts.set(personId, [
      contact("mia", { written_to: true, addresses: two }),
    ]);
    engine.people.timeline.get("mia")![2] = {
      connection_id: connectionId,
      item_id: "from-2",
      direction: "from",
      address: "MIA.work@example.invalid",
    };
    await run();
    expect(engine.books.links.map((l) => l.address)).toEqual([two[1]]);
  });

  it("takes the address from the email when the timeline names none", async () => {
    const two = ["mia@example.invalid", "mia.work@example.invalid"];
    engine.people.contacts.set(personId, [
      contact("mia", { written_to: true, addresses: two }),
    ]);
    bodies.set("from-2", { ...signed(), from: two[1] });
    await run();
    expect(engine.books.links.map((l) => l.address)).toEqual([two[1]]);
  });

  it("several addresses and none named: nothing is sent, and it is not read again", async () => {
    engine.people.contacts.set(personId, [
      contact("mia", {
        written_to: true,
        addresses: ["mia@example.invalid", "mia.work@example.invalid"],
      }),
    ]);
    await run();
    expect(engine.books.links).toEqual([]);
    await run(DAY);
    expect(reads).toEqual(["from-2"]);
  });

  it("again only after a newer email, and not within a week", async () => {
    await run();
    // nothing newer: not read again, however long it is
    await run(REREAD_AFTER_MS + DAY);
    expect(reads).toEqual(["from-2"]);

    // a newer email, but within the week
    engine.people.timeline.get("mia")!.unshift({
      connection_id: connectionId,
      item_id: "from-3",
      direction: "from",
    });
    bodies.set("from-3", signed("https://www.linkedin.com/in/mia-new"));
    await run(DAY);
    expect(reads).toEqual(["from-2"]);

    // a week after the last look
    await run(REREAD_AFTER_MS);
    expect(reads).toEqual(["from-2", "from-3"]);
  });

  it("not automatic, not me, nobody who has a LinkedIn already", async () => {
    engine.people.contacts.set(personId, [
      contact("auto", { written_to: true, automatic: true }),
      contact("me", { written_to: true, me: true }),
      contact("has", {
        written_to: true,
        linkedin: { url: mia, from: "hand" },
      }),
      contact("received-only", { written_to: false }),
    ]);
    for (const id of ["auto", "me", "has", "received-only"])
      engine.people.timeline.set(id, [
        { connection_id: connectionId, item_id: `x-${id}`, direction: "from" },
      ]);
    await run();
    expect(reads).toEqual([]);
  });

  it("mailing lists are skipped", async () => {
    bodies.set("from-2", { ...signed(), list: true });
    await run();
    expect(reads).toEqual(["from-2"]);
    expect(engine.books.links).toEqual([]);
  });

  it("two addresses or a company page: nothing is sent", async () => {
    bodies.set("from-2", {
      html: `<div class="gmail_signature"><a href="${mia}">a</a> <a href="https://www.linkedin.com/in/jo-made-up">b</a></div>`,
      list: false,
    });
    await run();
    expect(engine.books.links).toEqual([]);
  });

  it("an email of another person's mailbox is never read", async () => {
    const other = await ensureEngineConnection({
      source: "gmail",
      sourceRowId: users[1],
      now: new Date(time),
    });
    engine.people.timeline.set("mia", [
      {
        connection_id: other!.connectionId,
        item_id: "foreign-1",
        direction: "from",
      },
    ]);
    await run();
    expect(reads).toEqual([]);
    expect(engine.books.links).toEqual([]);
  });

  it("contacts without any email of theirs do not keep the others waiting", async () => {
    const silent = Array.from({ length: 12 }, (_, i) =>
      contact(`silent${i}`, { written_to: true }),
    );
    engine.people.contacts.set(personId, [
      ...silent,
      contact("mia", { written_to: true }),
    ]);
    for (const c of silent) engine.people.timeline.set(c.id, []);
    await run();
    await run();
    await run();
    expect(reads).toContain("from-2");
    expect(engine.books.links).toHaveLength(1);
  });

  it("a link the engine did not take is sent again with the next run", async () => {
    engine.forced.push({
      status: 503,
      code: "storage_unavailable",
      match: (r) => r.path === "/v1/contact-links",
    });
    await run();
    expect(engine.books.links).toEqual([]);
    engine.forced.length = 0;
    // not at once: the contact waits a day, behind the others
    await run();
    expect(engine.books.links).toEqual([]);
    await run(DAY);
    expect(engine.books.links).toHaveLength(1);
  });

  it("a body that cannot be read now is tried again the next day, and does not hold up the others", async () => {
    const stuck = Array.from({ length: 11 }, (_, i) =>
      contact(`stuck${i}`, {
        written_to: true,
        newest_date: "2026-12-20T10:00:00Z",
      }),
    );
    engine.people.contacts.set(personId, [
      ...stuck,
      contact("mia", { written_to: true, newest_date: "2026-12-01T10:00:00Z" }),
    ]);
    for (const c of stuck) {
      engine.people.timeline.set(c.id, [
        {
          connection_id: connectionId,
          item_id: `gone-${c.id}`,
          direction: "from",
        },
      ]);
      bodies.set(`gone-${c.id}`, new Error("made-up: message deleted"));
    }
    await run();
    await run();
    await run();
    // mia was reached although ten others always fail
    expect(reads).toContain("from-2");
    expect(engine.books.links).toHaveLength(1);
    // the failed ones come back a day later
    const before = reads.filter((r) => r.startsWith("gone-")).length;
    await run(DAY);
    expect(reads.filter((r) => r.startsWith("gone-")).length).toBeGreaterThan(
      before,
    );
  });

  it("a timeline that fails for one contact does not stop the others", async () => {
    engine.people.contacts.set(personId, [
      contact("broken", {
        written_to: true,
        newest_date: "2026-12-20T10:00:00Z",
      }),
      contact("mia", { written_to: true, newest_date: "2026-12-01T10:00:00Z" }),
    ]);
    engine.people.timeline.set("broken", []);
    engine.forced.push({
      status: 500,
      code: "storage_unavailable",
      match: (r) => r.path === "/v1/timeline" && r.body.contact === "broken",
    });
    await run();
    expect(reads).toContain("from-2");
    expect(engine.books.links).toHaveLength(1);
  });

  it("a link the engine did not take is sent again with the next run", async () => {
    engine.forced.push({
      status: 503,
      code: "storage_unavailable",
      match: (r) => r.path === "/v1/contact-links",
    });
    await run();
    expect(engine.books.links).toEqual([]);
    engine.forced.length = 0;
    // not at once: the contact waits a day, behind the others
    await run();
    expect(engine.books.links).toEqual([]);
    await run(DAY);
    expect(engine.books.links).toHaveLength(1);
  });

  it("a body that cannot be read now is tried again the next day, and does not hold up the others", async () => {
    const stuck = Array.from({ length: 11 }, (_, i) =>
      contact(`stuck${i}`, {
        written_to: true,
        newest_date: "2026-12-20T10:00:00Z",
      }),
    );
    engine.people.contacts.set(personId, [
      ...stuck,
      contact("mia", { written_to: true, newest_date: "2026-12-01T10:00:00Z" }),
    ]);
    for (const c of stuck) {
      engine.people.timeline.set(c.id, [
        {
          connection_id: connectionId,
          item_id: `gone-${c.id}`,
          direction: "from",
        },
      ]);
      bodies.set(`gone-${c.id}`, new Error("made-up: message deleted"));
    }
    await run();
    await run();
    await run();
    // mia was reached although ten others always fail
    expect(reads).toContain("from-2");
    expect(engine.books.links).toHaveLength(1);
    // the failed ones come back a day later
    const before = reads.filter((r) => r.startsWith("gone-")).length;
    await run(DAY);
    expect(reads.filter((r) => r.startsWith("gone-")).length).toBeGreaterThan(
      before,
    );
  });

  it("a timeline that fails for one contact does not stop the others", async () => {
    engine.people.contacts.set(personId, [
      contact("broken", { written_to: true }),
      contact("mia", { written_to: true }),
    ]);
    // the stand-in answers 404 for a contact it does not know
    engine.people.timeline.delete("broken");
    engine.people.contacts.get(personId)![0].id = "unknown-to-timeline";
    await run();
    expect(reads).toContain("from-2");
    expect(engine.books.links).toHaveLength(1);
  });

  it("engine without the routes: nothing is read or sent", async () => {
    engine.books.absent = true;
    await run();
    expect(reads).toEqual([]);
    expect(engine.requests.filter((r) => r.path === "/v1/contacts")).toEqual(
      [],
    );
  });

  it("unlinked while the email is read: no row is left", async () => {
    const { retireConnection } = await import("@/utils/engine/identity");
    const clock: RunClock = {
      now: () => new Date(time + 7 * HOUR),
      expired: () => false,
    };
    await runSignatureLinks(clock, async () => {
      await retireConnection(connectionId);
      return signed();
    });
    expect(await prisma.engineContactLinkRead.count()).toBe(0);
  });

  it("a person's rows go with the link", async () => {
    await run();
    expect(await prisma.engineContactLinkRead.count()).toBe(1);
    const { retireConnection } = await import("@/utils/engine/identity");
    await retireConnection(connectionId);
    expect(await prisma.engineContactLinkRead.count()).toBe(0);
  });
});

const HOUR = 60 * 60 * 1000;

async function run(afterMs = 7 * HOUR) {
  time += afterMs;
  const clock: RunClock = { now: () => new Date(time), expired: () => false };
  const readBody: ReadMailBody = async (_c, itemId) => {
    reads.push(itemId);
    const body = bodies.get(itemId);
    if (body instanceof Error) throw body;
    return body ?? null;
  };
  await runSignatureLinks(clock, readBody);
}

function contact(id: string, over: Partial<FakeContact> = {}): FakeContact {
  return fakeContact({
    id,
    addresses: [`${id}@example.invalid`],
    item_count: 2,
    newest_date: "2026-12-01T10:00:00Z",
    ...over,
  });
}

async function seedUser(id: string) {
  await prisma.user.create({ data: { id, email: `${id}@example.invalid` } });
  const account = await prisma.account.create({
    data: { userId: id, provider: "google", providerAccountId: `${id}-google` },
  });
  await prisma.emailAccount.create({
    data: {
      id,
      email: `${id}@example.invalid`,
      userId: id,
      accountId: account.id,
    },
  });
}

async function cleanup() {
  await prisma.engineOutbox.deleteMany();
  await prisma.engineConnection.deleteMany();
  await prisma.enginePerson.deleteMany();
  await prisma.user.deleteMany({ where: { id: { startsWith: "engine-sl-" } } });
}

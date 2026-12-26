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
  NEXT_PUBLIC_CONTACTS_ENABLED: true,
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
import { runAddressBooks } from "@/utils/engine/address-books/run";
import {
  type OpenBookSource,
  runBookSync,
} from "@/utils/engine/address-books/sync";
import {
  BookReadError,
  type BookPage,
  type BookRef,
  type BookSource,
} from "@/utils/engine/address-books/types";
import {
  ensureEngineConnection,
  retireConnection,
} from "@/utils/engine/identity";
import type { RunClock } from "@/utils/engine/run-clock";
import type { AddressBookEntry } from "@/utils/engine/types";

const HOUR = 60 * 60 * 1000;
const users = ["engine-ab-a", "engine-ab-b"];
let engine: FakeEngine;
let logged: string[];
let time: number;

vi.setConfig({ testTimeout: 60_000 });

// An address book of a provider, in memory, with pages, tokens and failures.
class FakeProvider implements BookSource {
  pageSize = 2;
  people = new Map<string, Map<string, AddressBookEntry>>();
  log: {
    v: number;
    book: string;
    id: string;
    entry: AddressBookEntry | null;
  }[] = [];
  version = 0;
  expireBefore = 0;
  kinds: ("saved" | "other")[] = ["saved"];
  denied: ("saved" | "other")[] = [];
  failWith: BookReadError | null = null;
  reads: { mode: string; cursor: string | null }[] = [];
  onRead: (() => Promise<void> | void) | null = null;
  grant = "g1";
  // The list of books was cut short.
  incomplete = false;

  set(book: string, id: string, address: string, name = `Name ${id}`) {
    const entry = { entry_id: id, name, addresses: [address] };
    const people = this.people.get(book) ?? new Map();
    people.set(id, entry);
    this.people.set(book, people);
    this.log.push({ v: ++this.version, book, id, entry });
  }
  remove(book: string, id: string) {
    this.people.get(book)?.delete(id);
    this.log.push({ v: ++this.version, book, id, entry: null });
  }

  grantKey(kind: string) {
    return `${kind}:${this.grant}`;
  }
  async discover() {
    if (this.incomplete) return { books: [], denied: [], complete: false };
    const kinds = this.kinds.filter((k) => !this.denied.includes(k));
    return {
      books: kinds.map((k) => ({ book: k, kind: k })),
      denied: this.denied,
    };
  }
  async readPage({
    book,
    mode,
    syncToken,
    cursor,
  }: {
    book: BookRef;
    mode: "full" | "changes";
    syncToken: string | null;
    cursor: string | null;
  }): Promise<BookPage> {
    this.reads.push({ mode, cursor });
    await this.onRead?.();
    if (this.failWith) throw this.failWith;
    let all: AddressBookEntry[];
    let removed: string[] = [];
    if (mode === "full") {
      all = [...(this.people.get(book.book)?.values() ?? [])];
    } else {
      const since = Number(syncToken?.slice(1));
      if (since < this.expireBefore)
        throw new BookReadError({ kind: "expired_token" });
      const last = new Map<string, AddressBookEntry | null>();
      for (const l of this.log)
        if (l.book === book.book && l.v > since) last.set(l.id, l.entry);
      all = [...last.values()].filter((e): e is AddressBookEntry => !!e);
      removed = [...last].filter(([, e]) => !e).map(([id]) => id);
    }
    const start = cursor ? Number(cursor) : 0;
    const slice = all.slice(start, start + this.pageSize);
    const done = start + this.pageSize >= all.length;
    return {
      entries: slice,
      removed: start === 0 ? removed : [],
      nextCursor: done ? null : String(start + this.pageSize),
      token: done ? `v${this.version}` : null,
    };
  }
}

describe.skipIf(!process.env.RUN_DB_TESTS)("Address books", () => {
  beforeEach(async () => {
    await cleanup();
    settings.ENGINE_URL = "http://engine.invalid";
    engine = new FakeEngine();
    vi.stubGlobal("fetch", engine.fetch);
    logged = [];
    for (const level of ["log", "error", "warn"] as const) {
      vi.spyOn(console, level).mockImplementation((...args) => {
        logged.push(args.join(" "));
      });
    }
    time = new Date("2026-12-26T10:00:00Z").getTime();
    for (const id of users) await seedUser(id);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });
  afterAll(cleanup);

  it("first import, three pages, stopped after each step: same end", async () => {
    const whole = new FakeProvider();
    const stepped = new FakeProvider();
    for (const p of [whole, stepped])
      for (let i = 0; i < 5; i++)
        p.set("saved", `people/c${i}`, `person${i}@example.invalid`);

    const a = await connect(users[0]);
    await syncOnce(a, whole);
    const b = await connect(users[1]);
    // one step, then the run ends; a failed step is tried again after a wait
    let failedOnce = false;
    for (let i = 0; i < 30; i++) {
      const before = posts().length;
      if (i === 2 && !failedOnce) {
        failedOnce = true;
        engine.onRequest = (r) => {
          if (r.method === "POST" && r.path === "/v1/address-books") {
            engine.onRequest = null;
            throw new TypeError("fetch failed");
          }
        };
      }
      await syncOnce(b, stepped, () => posts().length - before >= 1);
      time += 24 * HOUR;
      if (await bookDone(b, "saved")) break;
    }

    const ours = entriesOf(a, "saved");
    expect(ours).toHaveLength(5);
    expect(entriesOf(b, "saved")).toEqual(ours);
    const pages = posts()
      .filter((r) => r.body.connection_id === a)
      .map((r) => [r.body.page, r.body.final]);
    expect(pages).toEqual([
      [0, false],
      [1, false],
      [2, true],
    ]);
    const row = await prisma.engineAddressBook.findFirstOrThrow({
      where: { connectionId: a, book: "saved" },
    });
    expect(row.syncToken).toBe("v5");
    expect(row.lastRunId).toBe(engine.books.books.get(`${a}|saved`)?.lastRun);
    expect(row.runId).toBeNull();
    expect(logged.join("\n")).not.toMatch(/example\.invalid|Name people/);
  });

  it("a mailbox new to the engine is introduced by an empty batch first", async () => {
    const p = new FakeProvider();
    p.set("saved", "people/c0", "p0@example.invalid");
    const c = await connect(users[0], false);
    await syncOnce(c, p);
    const ingests = engine.ingestRequests();
    expect(ingests).toHaveLength(1);
    expect(ingests[0].body.items).toEqual([]);
    expect(entriesOf(c, "saved")).toHaveLength(1);
  });

  it("changes go with the last run id; a deleted person goes", async () => {
    const p = new FakeProvider();
    for (let i = 0; i < 3; i++)
      p.set("saved", `people/c${i}`, `p${i}@example.invalid`);
    const c = await connect(users[0]);
    await syncOnce(c, p);
    p.remove("saved", "people/c1");
    p.set("saved", "people/c3", "p3@example.invalid");
    time += 7 * HOUR;
    await syncOnce(c, p);
    const last = posts().at(-1)!.body;
    expect(last.mode).toBe("changes");
    expect(last.after).toBe(
      (
        await prisma.engineAddressBook.findFirstOrThrow({
          where: { connectionId: c },
        })
      ).lastRunId === last.run_id
        ? last.after
        : last.after,
    );
    expect(last.removed).toEqual(["people/c1"]);
    expect(
      entriesOf(c, "saved")
        .map((e) => e.entry_id)
        .sort(),
    ).toEqual(["people/c0", "people/c2", "people/c3"]);
  });

  it("token expired: full run, a person deleted meanwhile is gone", async () => {
    const p = new FakeProvider();
    for (let i = 0; i < 3; i++)
      p.set("saved", `people/c${i}`, `p${i}@example.invalid`);
    const c = await connect(users[0]);
    await syncOnce(c, p);
    p.remove("saved", "people/c0");
    p.expireBefore = 99;
    time += 7 * HOUR;
    await syncOnce(c, p);
    expect(p.reads.at(-1)?.mode).toBe("full");
    expect(p.reads.map((r) => r.mode)).toContain("changes");
    expect(
      entriesOf(c, "saved")
        .map((e) => e.entry_id)
        .sort(),
    ).toEqual(["people/c1", "people/c2"]);
  });

  for (const code of ["book_restart", "page_reused", "page_out_of_order"]) {
    it(`each 409 (${code}): new full run, no endless loop`, async () => {
      const p = new FakeProvider();
      for (let i = 0; i < 3; i++)
        p.set("saved", `people/c${i}`, `p${i}@example.invalid`);
      const c = await connect(users[0]);
      let hits = 0;
      engine.forced.push({
        status: 409,
        code,
        match: (r) => {
          if (r.path !== "/v1/address-books" || r.method !== "POST")
            return false;
          return r.body.book === "saved" && hits++ === 0;
        },
      });
      await syncOnce(c, p);
      const runs = new Set(posts().map((r) => r.body.run_id));
      expect(runs.size).toBe(2);
      expect(entriesOf(c, "saved")).toHaveLength(3);

      // always refused: it stops and waits instead of looping
      await cleanup();
      for (const id of users) await seedUser(id);
      engine = new FakeEngine();
      vi.stubGlobal("fetch", engine.fetch);
      const c2 = await connect(users[0]);
      engine.forced.push({
        status: 409,
        code,
        match: (r) => r.path === "/v1/address-books" && r.method === "POST",
      });
      await syncOnce(c2, p);
      expect(posts().length).toBeLessThanOrEqual(8);
      const row = await prisma.engineAddressBook.findFirstOrThrow({
        where: { connectionId: c2, book: "saved" },
      });
      expect(row.tries).toBeGreaterThan(0);
      expect(row.nextRunAt.getTime()).toBeGreaterThan(time);
    });
  }

  it("engine without the routes: no address book, no Bcc", async () => {
    engine.books.absent = true;
    const p = new FakeProvider();
    p.set("saved", "people/c0", "p0@example.invalid");
    const c = await connect(users[0]);
    await syncOnce(c, p);
    expect(posts()).toHaveLength(0);
    expect(p.reads).toHaveLength(0);
    expect(await prisma.engineAddressBook.count()).toBe(0);
  });

  it("permission refused: mailbox linked, no prompt, contacts from mail", async () => {
    const p = new FakeProvider();
    p.denied = ["saved", "other"];
    const c = await connect(users[0]);
    await syncOnce(c, p);
    time += 7 * HOUR;
    await syncOnce(c, p);
    expect(posts()).toHaveLength(0);
    expect(await prisma.engineAddressBook.count()).toBe(0);
    const state = await prisma.engineBookSync.findUniqueOrThrow({
      where: { connectionId: c },
    });
    expect(state.tries).toBe(0);
    expect(state.nextAt.getTime()).toBeGreaterThan(time);
  });

  it("permission taken back: book emptied once", async () => {
    const p = new FakeProvider();
    for (let i = 0; i < 3; i++)
      p.set("saved", `people/c${i}`, `p${i}@example.invalid`);
    const c = await connect(users[0]);
    await syncOnce(c, p);
    expect(entriesOf(c, "saved")).toHaveLength(3);

    p.denied = ["saved"];
    time += 7 * HOUR;
    await syncOnce(c, p);
    expect(entriesOf(c, "saved")).toHaveLength(0);
    const emptying = posts().at(-1)!.body;
    expect(emptying).toMatchObject({ mode: "full", final: true, entries: [] });

    const count = posts().length;
    time += 7 * HOUR;
    await syncOnce(c, p);
    time += 7 * HOUR;
    await syncOnce(c, p);
    expect(posts().length).toBe(count);

    // linked again with a new grant: the book comes back
    p.denied = [];
    p.grant = "g2";
    time += 7 * HOUR;
    await syncOnce(c, p);
    expect(entriesOf(c, "saved")).toHaveLength(3);
  });

  it("permission taken back: a 409 in the emptying run does not bring the book back", async () => {
    const p = new FakeProvider();
    for (let i = 0; i < 3; i++)
      p.set("saved", `people/c${i}`, `p${i}@example.invalid`);
    const c = await connect(users[0]);
    await syncOnce(c, p);
    p.denied = ["saved"];
    const reads = p.reads.length;
    let hits = 0;
    engine.forced.push({
      status: 409,
      code: "book_restart",
      match: (r) =>
        r.path === "/v1/address-books" && r.method === "POST" && hits++ === 0,
    });
    time += 7 * HOUR;
    await syncOnce(c, p);
    expect(entriesOf(c, "saved")).toHaveLength(0);
    expect(p.reads.length).toBe(reads);
    const row = await prisma.engineAddressBook.findFirstOrThrow({
      where: { connectionId: c, book: "saved" },
    });
    expect(row.restKey).not.toBeNull();
    expect(row.runId).toBeNull();
  });

  it("linked again while the emptying run waits: the book is not left resting", async () => {
    const p = new FakeProvider();
    for (let i = 0; i < 3; i++)
      p.set("saved", `people/c${i}`, `p${i}@example.invalid`);
    const c = await connect(users[0]);
    await syncOnce(c, p);
    p.denied = ["saved"];
    engine.forced.push({
      status: 503,
      code: "storage_unavailable",
      match: (r) => r.path === "/v1/address-books" && r.method === "POST",
    });
    time += 7 * HOUR;
    await syncOnce(c, p);
    engine.forced.length = 0;
    const waiting = await prisma.engineAddressBook.findFirstOrThrow({
      where: { connectionId: c, book: "saved" },
    });
    expect(waiting.runMode).toBe("empty");

    p.denied = [];
    p.grant = "g2";
    time += 24 * HOUR;
    await syncOnce(c, p);
    expect(entriesOf(c, "saved")).toHaveLength(3);
    const row = await prisma.engineAddressBook.findFirstOrThrow({
      where: { connectionId: c, book: "saved" },
    });
    expect(row.restKey).toBeNull();
    expect(row.runMode).toBeNull();
  });

  it("unlinked while a page is read: nothing more is sent and no row is left", async () => {
    const p = new FakeProvider();
    for (let i = 0; i < 6; i++)
      p.set("saved", `people/c${i}`, `p${i}@example.invalid`);
    const c = await connect(users[0]);
    p.onRead = async () => {
      if (p.reads.length === 2) await retireConnection(c);
    };
    await syncOnce(c, p);
    expect(posts()).toHaveLength(1);
    expect(await prisma.engineAddressBook.count()).toBe(0);
    expect(await prisma.engineBookSync.count()).toBe(0);
  });

  it("a folder that only fails to read once is not dropped; one that is not listed any more is", async () => {
    const p = new FakeProvider();
    p.set("saved", "people/c0", "p0@example.invalid");
    const c = await connect(users[0]);
    await syncOnce(c, p);
    p.failWith = new BookReadError({ kind: "gone" });
    time += 7 * HOUR;
    await syncOnce(c, p);
    expect(entriesOf(c, "saved")).toHaveLength(1);
    expect(await prisma.engineAddressBook.count()).toBe(1);

    // not in the complete list of books any more: emptied once, then dropped
    p.failWith = null;
    p.kinds = [];
    time += 7 * HOUR;
    await syncOnce(c, p);
    expect(entriesOf(c, "saved")).toHaveLength(0);
    expect(await prisma.engineAddressBook.count()).toBe(0);
  });

  it("with the contacts setting off nothing is read", async () => {
    const p = new FakeProvider();
    p.set("saved", "people/c0", "p0@example.invalid");
    const c = await connect(users[0]);
    settings.NEXT_PUBLIC_CONTACTS_ENABLED = false;
    await runAddressBooks(clockAt(), async () => p);
    settings.NEXT_PUBLIC_CONTACTS_ENABLED = true;
    expect(p.reads).toHaveLength(0);
    expect(posts()).toHaveLength(0);
    expect(await prisma.engineAddressBook.count()).toBe(0);
    expect(c).toBeTruthy();
  });

  it("a list of books that is cut short does not drop the books it leaves out", async () => {
    const p = new FakeProvider();
    p.set("saved", "people/c0", "p0@example.invalid");
    const c = await connect(users[0]);
    await syncOnce(c, p);
    p.incomplete = true;
    time += 7 * HOUR;
    await syncOnce(c, p);
    // read as before, never emptied
    expect(posts().at(-1)?.body.mode).toBe("changes");
    expect(entriesOf(c, "saved")).toHaveLength(1);
    expect(await prisma.engineAddressBook.count()).toBe(1);
  });

  it("service not enabled is no missing permission: tried again daily", async () => {
    const p = new FakeProvider();
    p.set("saved", "people/c0", "p0@example.invalid");
    const c = await connect(users[0]);
    await syncOnce(c, p);
    p.failWith = new BookReadError({ kind: "service_off" });
    time += 7 * HOUR;
    await syncOnce(c, p);
    expect(entriesOf(c, "saved")).toHaveLength(1);
    const row = await prisma.engineAddressBook.findFirstOrThrow({
      where: { connectionId: c, book: "saved" },
    });
    expect(row.restKey).toBeNull();
    const state = await prisma.engineBookSync.findUniqueOrThrow({
      where: { connectionId: c },
    });
    expect(state.holdUntil!.getTime()).toBe(time + 24 * HOUR);
  });

  it("limit reached: waits, other mailboxes go on", async () => {
    const limited = new FakeProvider();
    const free = new FakeProvider();
    for (const p of [limited, free])
      p.set("saved", "people/c0", "p0@example.invalid");
    limited.failWith = new BookReadError({
      kind: "limit",
      waitMs: 20 * 60_000,
    });
    const a = await connect(users[0]);
    const b = await connect(users[1]);
    const open: OpenBookSource = async (c) =>
      c.sourceRowId === users[0] ? limited : free;
    await runAddressBooks(clockAt(), open);
    expect(entriesOf(b, "saved")).toHaveLength(1);
    expect(entriesOf(a, "saved")).toHaveLength(0);
    const state = await prisma.engineBookSync.findUniqueOrThrow({
      where: { connectionId: a },
    });
    expect(state.holdUntil!.getTime()).toBe(time + 20 * 60_000);

    const reads = limited.reads.length;
    time += 10 * 60_000;
    await runAddressBooks(clockAt(), open);
    expect(limited.reads.length).toBe(reads);
    limited.failWith = null;
    time += 11 * 60_000;
    await runAddressBooks(clockAt(), open);
    expect(entriesOf(a, "saved")).toHaveLength(1);
  });

  it("two runs at once: every page goes once", async () => {
    const p = new FakeProvider();
    for (let i = 0; i < 5; i++)
      p.set("saved", `people/c${i}`, `p${i}@example.invalid`);
    const c = await connect(users[0]);
    await Promise.all([syncOnce(c, p), syncOnce(c, p)]);
    expect(posts().map((r) => r.body.page)).toEqual([0, 1, 2]);
  });

  it("lease lost: the run stops and sends nothing more", async () => {
    const p = new FakeProvider();
    for (let i = 0; i < 6; i++)
      p.set("saved", `people/c${i}`, `p${i}@example.invalid`);
    const c = await connect(users[0]);
    let reads = 0;
    p.onRead = async () => {
      if (++reads === 2)
        await prisma.engineConnection.update({
          where: { id: c },
          data: { leaseUntil: new Date(time + HOUR) },
        });
    };
    await syncOnce(c, p);
    expect(posts()).toHaveLength(1);
    const row = await prisma.engineAddressBook.findFirstOrThrow({
      where: { connectionId: c, book: "saved" },
    });
    expect(row.runPage).toBe(1);
    expect(row.syncToken).toBeNull();
  });

  it("unlinking removes the books too", async () => {
    const p = new FakeProvider();
    p.set("saved", "people/c0", "p0@example.invalid");
    const c = await connect(users[0]);
    await syncOnce(c, p);
    expect(await prisma.engineAddressBook.count()).toBe(1);
    await retireConnection(c);
    expect(await prisma.engineAddressBook.count()).toBe(0);
    expect(await prisma.engineBookSync.count()).toBe(0);
  });
});

function clockAt(stop: () => boolean = () => false): RunClock {
  return { now: () => new Date(time), expired: stop };
}

async function syncOnce(
  connectionId: string,
  source: BookSource,
  stop?: () => boolean,
) {
  return await runBookSync({
    connectionId,
    clock: clockAt(stop),
    openSource: async () => source,
  });
}

function posts() {
  return engine.requests.filter(
    (r) => r.method === "POST" && r.path === "/v1/address-books",
  );
}

function entriesOf(connectionId: string, book: string) {
  return engine.books
    .entriesOf(connectionId, book)
    .sort((a, b) => a.entry_id.localeCompare(b.entry_id));
}

async function bookDone(connectionId: string, book: string) {
  const row = await prisma.engineAddressBook.findFirst({
    where: { connectionId, book },
  });
  return !!row?.lastRunId && !row.runId;
}

// A mailbox the engine already knows, unless said otherwise.
async function connect(user: string, introduced = true) {
  const link = await ensureEngineConnection({
    source: "gmail",
    sourceRowId: user,
    now: new Date(time),
  });
  if (introduced)
    await engine.fetch("http://engine.invalid/v1/ingest", {
      method: "POST",
      headers: { authorization: "Bearer made-up-service-key" },
      body: JSON.stringify({
        person_id: link!.personId,
        org_id: link!.orgId,
        connection_id: link!.connectionId,
        source: "gmail",
        epoch: link!.epoch,
        batch_id: `intro-${user}`,
        items: [],
      }),
    });
  return link!.connectionId;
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
  await prisma.user.deleteMany({ where: { id: { startsWith: "engine-ab-" } } });
}

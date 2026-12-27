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

const world = vi.hoisted(() => ({
  boxes: new Map<string, { client: unknown }>(),
  thrownInside: [] as number[],
  store: new Map<string, unknown>(),
  broken: new Set<string>(),
  budgetCalls: [] as {
    priority: string;
    cost: number;
    emailAccountId: string;
  }[],
  pauseMs: 0,
  slowMs: 0,
}));
vi.mock("@/utils/email/local-mail-sync-budget", async (importOriginal) => {
  const actual =
    await importOriginal<
      typeof import("@/utils/email/local-mail-sync-budget")
    >();
  return {
    ...actual,
    withLocalMailSyncBudget: async (
      input: { priority: string; cost: number; emailAccountId: string },
      operation: (signal: AbortSignal) => Promise<unknown>,
    ) => {
      world.budgetCalls.push(input);
      if (world.pauseMs)
        throw new actual.LocalMailSyncPausedError(world.pauseMs);
      if (world.slowMs)
        await new Promise((resolve) => setTimeout(resolve, world.slowMs));
      try {
        return await operation(new AbortController().signal);
      } catch (error) {
        world.thrownInside.push(
          (error as { statusCode?: number }).statusCode ?? 0,
        );
        throw error;
      }
    },
  };
});
vi.mock("@/utils/email-account-client", () => ({
  getOutlookClientForEmail: async ({
    emailAccountId,
  }: {
    emailAccountId: string;
  }) => {
    const box = world.boxes.get(emailAccountId);
    if (!box || world.broken.has(emailAccountId))
      throw new Error(`token failure for ${emailAccountId}@example.invalid`);
    return box.client;
  },
}));
vi.mock("@/utils/redis", () => ({
  redis: {
    get: async (key: string) => world.store.get(key) ?? null,
    set: async (key: string, value: unknown) => {
      world.store.set(key, value);
      return "OK";
    },
  },
}));

import prisma from "@/utils/prisma";
import { forgetAddressBookSupport } from "@/utils/engine/address-books/support";
import { FakeEngine } from "@/__tests__/helpers/engine-fake";
import { FakeOutlook } from "@/__tests__/helpers/outlook-fake";
import { unregisterEngineFeed } from "@/utils/engine/feed";
import { mailFeed } from "@/utils/engine/mail/mail-feed";
import { runEngineMail } from "@/utils/engine/mail/run";
import { runMailReader } from "@/utils/engine/mail/reader";
import "@/utils/engine/mail/register";
import { registerEngineFeed } from "@/utils/engine/feed";
import { createRunClock } from "@/utils/engine/run-clock";
import { runEngineSync } from "@/utils/engine/run";
import { searchEngine } from "@/utils/engine/search";

const MINUTE = 60 * 1000;
const users = ["engine-a", "engine-b"];
let engine: FakeEngine;
let logged: string[];
let clock: Date;
let a: FakeOutlook;
let b: FakeOutlook;

class Crash extends Error {
  constructor() {
    super("crash");
    this.name = "Crash";
  }
}

vi.setConfig({ testTimeout: 120_000 });

describe.skipIf(!process.env.RUN_DB_TESTS)(
  "Engine mail reader, Outlook",
  () => {
    beforeEach(async () => {
      await cleanup();
      settings.ENGINE_URL = "http://engine.invalid";
      settings.ENGINE_SERVICE_KEY = "made-up-service-key";
      settings.ENGINE_CLAIM_KEY = "made-up-claim-key-of-32-characters!!";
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
      clock = new Date("2026-12-25T10:00:00Z");
      forgetAddressBookSupport();
      registerEngineFeed("microsoft_mail", mailFeed);
      a = new FakeOutlook();
      b = new FakeOutlook();
      a.now = b.now = clock.getTime();
      world.boxes = new Map([
        ["engine-a", a],
        ["engine-b", b],
      ]);
      world.broken.clear();
      world.budgetCalls = [];
      world.thrownInside = [];
      world.store.clear();
      world.pauseMs = 0;
      world.slowMs = 0;
      for (const id of users) await seedUser(id);
    });
    afterEach(() => {
      vi.unstubAllGlobals();
      vi.restoreAllMocks();
      unregisterEngineFeed("microsoft_mail");
    });
    afterAll(cleanup);

    it("one mailbox of 250 survives a stop, a replay, a move, a trash, a restore and a permanent deletion: the engine holds exactly the mailbox", async () => {
      await prisma.user.delete({ where: { id: "engine-b" } });
      fill(a, 250);

      // Stop after the first list page was saved.
      a.beforeCall = ({ url, count }) => {
        if (url === "/me/messages" && count > 8) throw new Crash();
      };
      await step();
      const afterStop = await prisma.engineMailReader.findFirstOrThrow();
      expect(afterStop.catchupCursor).not.toBeNull();
      expect(afterStop.tries).toBe(1);
      expect(await prisma.engineMailItem.count()).toBeGreaterThanOrEqual(50);

      // Stop after a page was asked, before its commit; the process died holding the lease.
      const asked = a.count("/me/messages");
      a.beforeCall = ({ url }) => {
        if (url === "/me/messages") throw new Crash();
      };
      await prisma.engineMailReader.updateMany({
        data: { leaseUntil: new Date(clock.getTime() + 10 * MINUTE) },
      });
      await step(MINUTE);
      expect(a.count("/me/messages")).toBe(asked); // still held: nobody else asks
      await step(11 * MINUTE);
      a.beforeCall = null;
      for (let i = 0; i < 12; i++) await step(11 * MINUTE);
      expect(await engineIds()).toEqual(expectedIds(a));
      expect(await prisma.engineMailItem.count()).toBe(250);

      // A change page replayed: nothing is sent twice.
      a.now = clock.getTime();
      a.add({ id: "new-1", received: clock.getTime() });
      a.move("m002", "deleteditems");
      const cursorBefore = (await prisma.engineMailReader.findFirstOrThrow())
        .changeCursor;
      await step();
      const sent = await outboxItemsSent();
      await prisma.engineMailReader.updateMany({
        data: { changeCursor: cursorBefore },
      });
      await step();
      expect(await outboxItemsSent()).toBe(sent);
      expect(await engineIds()).toEqual(expectedIds(a));
      expect(await engineIds()).not.toContain("m002");
      expect(await engineIds()).toContain("new-1");

      // Moved to another folder: still there, in the folder's name.
      a.addFolder("F-clients", "clients", "F-root");
      a.now = clock.getTime();
      a.change("m005", { parentFolderId: "F-clients" });
      await step();
      const moved = engine
        .visibleItems((await link()).id)
        .find((i) => i.item_id === "m005");
      expect(moved?.labels).toContain("clients");

      // Trashed, restored, permanently deleted.
      a.now = clock.getTime();
      a.move("m010", "deleteditems");
      await step();
      expect(await engineIds()).not.toContain("m010");
      expect(await engineIds()).not.toContain("m010/file/1");
      a.now = clock.getTime();
      a.move("m010", "inbox");
      await step();
      expect(await engineIds()).toContain("m010");
      expect(await engineIds()).toContain("m010/file/1");
      a.remove("m020");
      // Found by the check, six hours later, not by the changes.
      for (let i = 0; i < 4; i++) await step(2 * HOUR());
      expect(await engineIds()).toEqual(expectedIds(a));
      expect(await engineIds()).not.toContain("m020");
    });

    it("two people: the same message id in both mailboxes, each finds only their own, a failing mailbox holds up no one", async () => {
      a.add({ id: "same-1", subject: "alphaword plan" });
      b.add({ id: "same-1", subject: "betaword plan" });
      await step();
      await step();
      expect(
        (await searchEngine("engine-a", { query: "plan" })).items.map(
          (i) => i.title,
        ),
      ).toEqual(["alphaword plan"]);
      expect(
        (await searchEngine("engine-b", { query: "plan" })).items.map(
          (i) => i.title,
        ),
      ).toEqual(["betaword plan"]);

      world.broken.add("engine-a");
      b.now = clock.getTime();
      b.add({ id: "same-2", subject: "betaword later" });
      await step();
      expect(
        (await searchEngine("engine-b", { query: "later" })).items,
      ).toHaveLength(1);
      expect((await readerOf("engine-a")).tries).toBe(1);
      expect((await readerOf("engine-b")).tries).toBe(0);
    });

    it("Bcc of sent mail goes, of received mail never; old sent mail once more, once only", async () => {
      const sentFolder = a.folderId("sentitems");
      engine.books.absent = true;
      a.add({
        id: "s1",
        parentFolderId: sentFolder,
        bcc: ["bcc1@example.invalid"],
      });
      a.add({ id: "r1", bcc: ["stranger@example.invalid"] });
      await step();
      const everything = () => JSON.stringify(engine.requests);
      expect(everything()).not.toContain("bcc1@");
      const reads = (id: string) =>
        engine
          .ingestRequests()
          .flatMap((r) => r.body.items)
          .filter((i: { item_id: string }) => i.item_id === id).length;
      expect([reads("s1"), reads("r1")]).toEqual([1, 1]);

      engine.books.absent = false;
      forgetAddressBookSupport();
      await step();
      await step();
      await step();
      expect(everything()).toContain("bcc1@");
      expect(everything()).not.toContain("stranger@");
      expect([reads("s1"), reads("r1")]).toEqual([2, 1]);
      await step();
      await step();
      expect([reads("s1"), reads("r1")]).toEqual([2, 1]);
    });

    it("bulk mark: stored mail is listed again with its headers and only marked mail is sent again; an engine without the fields gets none", async () => {
      engine.noContactFields = true;
      a.add({
        id: "n1",
        headers: { "List-Unsubscribe": "<mailto:u@n.invalid>" },
      });
      a.add({
        id: "g1",
        headers: {
          "List-Id": "<g.invalid>",
          "List-Post": "<mailto:g@g.invalid>",
        },
      });
      a.add({ id: "p1" });
      await step();
      await step();
      expect(JSON.stringify(engine.requests)).not.toContain('"bulk"');
      const sends = (id: string) =>
        engine
          .ingestRequests()
          .flatMap((r) => r.body.items)
          .filter((i: { item_id: string }) => i.item_id === id).length;
      expect([sends("n1"), sends("g1"), sends("p1")]).toEqual([1, 1, 1]);

      engine.noContactFields = false;
      forgetAddressBookSupport();
      for (let i = 0; i < 4; i++) await step();
      const stored = engine.visibleItems((await link()).id);
      const bulk = (id: string) =>
        stored.find((i) => i.item_id === id)?.bulk === true;
      expect([bulk("n1"), bulk("g1"), bulk("p1")]).toEqual([
        true,
        false,
        false,
      ]);
      expect([sends("n1"), sends("g1"), sends("p1")]).toEqual([2, 1, 1]);
      expect((await readerOf("engine-a")).bulkDone).toBe(true);

      for (let i = 0; i < 3; i++) await step();
      expect([sends("n1"), sends("g1"), sends("p1")]).toEqual([2, 1, 1]);
    });

    it("bulk mark: mail from before and after the first reading, all stored without a mark, is marked once; nothing else is sent", async () => {
      engine.noContactFields = true;
      const news = { "List-Unsubscribe": "<mailto:u@n.invalid>" };
      a.add({ id: "n-old", headers: news });
      a.add({ id: "p-old" });
      await step();
      // The first reading looks 30 days ahead; the new mail is later than that.
      await step(31 * 24 * 60 * MINUTE);
      a.add({ id: "n-new", headers: news, received: clock.getTime() });
      a.add({ id: "p-new", received: clock.getTime() });
      await step();
      // Later mail moves the changes list past the new mail.
      await step(60 * MINUTE);
      a.add({ id: "p-later", received: clock.getTime() });
      await step();
      await step();
      expect(engine.visibleItems((await link()).id)).toHaveLength(5);
      expect(JSON.stringify(engine.requests)).not.toContain('"bulk"');
      const sends = (id: string) =>
        engine
          .ingestRequests()
          .flatMap((r) => r.body.items)
          .filter((i: { item_id: string }) => i.item_id === id).length;
      expect(
        ["n-old", "n-new", "p-old", "p-new", "p-later"].map(sends),
      ).toEqual([1, 1, 1, 1, 1]);

      engine.noContactFields = false;
      forgetAddressBookSupport();
      for (let i = 0; i < 5; i++) await step();
      const stored = engine.visibleItems((await link()).id);
      expect(
        stored
          .filter((i) => i.bulk === true)
          .map((i) => i.item_id)
          .sort(),
      ).toEqual(["n-new", "n-old"]);
      expect(
        ["n-old", "n-new", "p-old", "p-new", "p-later"].map(sends),
      ).toEqual([2, 2, 1, 1, 1]);
      expect((await readerOf("engine-a")).bulkDone).toBe(true);
      for (let i = 0; i < 3; i++) await step();
      expect(
        ["n-old", "n-new", "p-old", "p-new", "p-later"].map(sends),
      ).toEqual([2, 2, 1, 1, 1]);
    });

    it("bulk mark: a page of mail that came without any headers is not done; it is logged once and read again at the next run", async () => {
      engine.noContactFields = true;
      a.add({
        id: "n1",
        headers: { "List-Unsubscribe": "<mailto:u@n.invalid>" },
      });
      a.add({ id: "p1" });
      await step();
      await step();
      engine.noContactFields = false;
      forgetAddressBookSupport();
      a.withholdHeaders = true;
      logged.length = 0;
      await step();
      await step();
      const warnings = () =>
        logged.filter((l) => l.includes("came without headers")).length;
      expect(warnings()).toBe(1);
      expect((await readerOf("engine-a")).bulkDone).toBe(false);
      expect(JSON.stringify(engine.requests)).not.toContain('"bulk"');
      expect(logged.join("\n")).not.toContain("n.invalid");

      a.withholdHeaders = false;
      for (let i = 0; i < 4; i++) await step();
      const stored = engine.visibleItems((await link()).id);
      expect(stored.find((i) => i.item_id === "n1")?.bulk).toBe(true);
      expect((await readerOf("engine-a")).bulkDone).toBe(true);
    });

    it("bulk mark: on a page where only some mail lacks headers, those are left out and read again; a stored newsletter mark is never replaced by a guess; mail that never has headers is read once more only", async () => {
      engine.noContactFields = true;
      const news = { "List-Unsubscribe": "<mailto:u@n.invalid>" };
      a.add({ id: "n1", headers: news });
      a.add({ id: "n2", headers: news });
      a.add({ id: "p1" });
      await step();
      await step();
      engine.noContactFields = false;
      forgetAddressBookSupport();
      a.withheld.add("n1");
      for (let i = 0; i < 5; i++) await step();
      const linkId = (await link()).id;
      const stored = () => engine.visibleItems(linkId);
      expect(stored().find((i) => i.item_id === "n2")?.bulk).toBe(true);
      expect(stored().find((i) => i.item_id === "n1")?.bulk).toBeUndefined();
      expect((await readerOf("engine-a")).bulkDone).toBe(true);
      const reads = () => a.count("/me/messages/n1");
      const readsBefore = reads();
      for (let i = 0; i < 4; i++) await step();
      expect(reads()).toBe(readsBefore);

      // The headers come back: the mail is marked when it next changes.
      a.withheld.delete("n1");
      a.change("n1", { subject: "Made-up change" });
      for (let i = 0; i < 3; i++) await step();
      expect(stored().find((i) => i.item_id === "n1")?.bulk).toBe(true);

      // Stored as a newsletter, it changes while Graph leaves its headers out.
      a.withheld.add("n1");
      const readsAlone = reads();
      a.change("n1", { subject: "Made-up change again" });
      a.change("n2", { subject: "Made-up change beside it" });
      for (let i = 0; i < 3; i++) await step();
      // Its row is stored, so the page's answer is used; it is not read alone.
      expect(reads()).toBe(readsAlone);
      expect(stored().find((i) => i.item_id === "n1")?.title).toBe(
        "Made-up change again",
      );
      expect(stored().find((i) => i.item_id === "n1")?.bulk).toBe(true);
    });

    it("bulk mark: a whole page that never has headers is passed after a few rounds", async () => {
      engine.noContactFields = true;
      a.add({
        id: "n1",
        headers: { "List-Unsubscribe": "<mailto:u@n.invalid>" },
      });
      a.add({ id: "p1" });
      await step();
      await step();
      engine.noContactFields = false;
      forgetAddressBookSupport();
      a.withholdHeaders = true;
      for (let i = 0; i < 12; i++) await step();
      expect((await readerOf("engine-a")).bulkDone).toBe(true);
      expect(JSON.stringify(engine.requests)).not.toContain('"bulk"');
    });

    it("bulk mark: mail without headers on a first listing that has some is read alone", async () => {
      a.withheld.add("n1");
      a.add({
        id: "n1",
        headers: { "List-Unsubscribe": "<mailto:u@n.invalid>" },
      });
      a.add({
        id: "n2",
        headers: { "List-Unsubscribe": "<mailto:u@n.invalid>" },
      });
      for (let i = 0; i < 4; i++) await step();
      expect(a.count("/me/messages/n1")).toBeGreaterThan(0);
      expect(a.count("/me/messages/n2")).toBe(0);
      const stored = engine.visibleItems((await link()).id);
      expect(stored.map((i) => i.item_id).sort()).toEqual(["n1", "n2"]);
      expect(stored.find((i) => i.item_id === "n2")?.bulk).toBe(true);
    });

    it("bulk mark: a page of drafts only does not stop the round", async () => {
      engine.noContactFields = true;
      a.add({ id: "d1", isDraft: true });
      await step();
      await step();
      engine.noContactFields = false;
      forgetAddressBookSupport();
      a.withholdHeaders = true;
      for (let i = 0; i < 4; i++) await step();
      expect((await readerOf("engine-a")).bulkDone).toBe(true);
    });

    it("an engine that blips does not take the Bcc of sent mail away", async () => {
      const sentFolder = a.folderId("sentitems");
      a.add({
        id: "s1",
        parentFolderId: sentFolder,
        bcc: ["bcc1@example.invalid"],
      });
      await step();
      await step();
      await step();
      const conn = await link();
      expect((await readerOf("engine-a")).bccDone).toBe(true);
      const sends = () =>
        engine
          .ingestRequests()
          .flatMap((r) => r.body.items)
          .filter((i: { item_id: string }) => i.item_id === "s1");
      const before = sends().length;
      forgetAddressBookSupport();
      engine.down = 503;
      // the permanent-deletion check and a change meet an engine that is not answering
      await step(2 * 24 * 60 * MINUTE);
      engine.down = null;
      forgetAddressBookSupport();
      await step();
      await step();
      const people = engine
        .visibleItems(conn.id)
        .filter((i) => i.item_id === "s1")
        .flatMap((i) => (i.people ?? []) as { role: string }[]);
      expect(people.some((p) => p.role === "bcc")).toBe(true);
      // not sent again without its Bcc
      const last = sends().at(-1) as { people?: { role: string }[] };
      expect(last.people?.some((p) => p.role === "bcc")).toBe(true);
      expect(sends().length).toBeLessThanOrEqual(before + 1);
    });

    it("words planted in body, preview and attachment data are never requested, stored, sent or logged; no address or subject in logs", async () => {
      a.add({
        id: "p1",
        subject: "secretsubject",
        attachments: [
          {
            id: "x",
            name: "plan.pdf",
            contentType: "application/pdf",
            size: 10,
            isInline: false,
          },
        ],
      });
      await step();
      await step();
      world.broken.add("engine-a");
      await step(HOUR());
      world.broken.clear();
      const urls = JSON.stringify(a.calls);
      for (const word of ["body", "Preview", "contentBytes"])
        expect(urls).not.toContain(word);
      const everything = JSON.stringify(
        [
          await prisma.engineOutbox.findMany(),
          await prisma.engineMailItem.findMany(),
          engine.requests,
          logged,
        ],
        (_key, value) => (typeof value === "bigint" ? String(value) : value),
      );
      for (const word of ["BODYWORD", "PREVIEWWORD", "ATTACHMENTWORD"])
        expect(everything).not.toContain(word);
      const text = logged.join("\n");
      expect(text).not.toContain("secretsubject");
      expect(text).not.toContain("example.invalid");
      expect(await engineIds()).toEqual(["p1", "p1/file/1"]);
    });

    it("every request is in the budget, at cost 1 for Microsoft; engine off asks nothing", async () => {
      fill(a, 60);
      await step();
      await step();
      const mine = world.budgetCalls.filter(
        (c) => c.emailAccountId === "engine-a",
      );
      expect(mine.length).toBe(a.calls.length);
      expect(mine.every((c) => c.cost === 1)).toBe(true);
      expect(world.budgetCalls.some((c) => c.priority === "backfill")).toBe(
        true,
      );
      expect(world.budgetCalls.some((c) => c.priority === "current")).toBe(
        true,
      );
      settings.ENGINE_URL = undefined;
      const calls = a.calls.length;
      expect(await runEngineMail(clock)).toEqual({ engine: "off" });
      expect(a.calls.length).toBe(calls);
    });

    it("120 messages changed in one second all arrive; a refused link goes on from the time", async () => {
      for (const mode of ["good", "other-host", "server-400"] as const) {
        await cleanup();
        for (const id of users) await seedUser(id);
        a = new FakeOutlook();
        a.linkMode = mode;
        world.boxes.set("engine-a", a);
        a.now = clock.getTime();
        const second = Date.parse("2026-12-20T10:00:00Z");
        for (let i = 0; i < 120; i++)
          a.add({
            id: `s${String(i).padStart(3, "0")}`,
            received: second,
            modified: second,
          });
        await step();
        await step();
        expect((await engineIds()).length).toBe(120);
        // The same second again, as changes.
        a.now = clock.getTime() + MINUTE;
        for (let i = 0; i < 120; i++)
          a.change(`s${String(i).padStart(3, "0")}`, { subject: `again ${i}` });
        await step();
        await step();
        const titles = engine
          .visibleItems((await link()).id)
          .filter((i) => i.title?.startsWith("again"));
        expect(titles).toHaveLength(120);
      }
    });

    it("a message the check did not name but that exists stays; a check stopped halfway deletes nothing", async () => {
      fill(a, 20);
      await step();
      await step();
      expect(await engineIds()).toEqual(expectedIds(a));
      // Left out of every list, still there: the check reads it alone and keeps it.
      a.hidden.add("m003");
      // Gone for good, but the check stops before it could say so.
      a.remove("m004");
      const sentBefore = await outboxItemsSent();
      a.beforeCall = ({ url }) => {
        if (url === "/me/messages") throw new Crash();
      };
      for (let i = 0; i < 4; i++) await step(2 * HOUR());
      expect(await outboxItemsSent()).toBe(sentBefore);
      expect(await engineIds()).toContain("m004");
      a.beforeCall = null;
      for (let i = 0; i < 6; i++) await step(2 * HOUR());
      expect(await engineIds()).toContain("m003");
      expect(await engineIds()).not.toContain("m004");
    });

    it("a folder moved into Deleted Items takes its mail out; mail below Junk Email never goes in", async () => {
      a.addFolder("F-work", "work", "F-root");
      a.addFolder("F-junk-sub", "sub", "F-junkemail");
      a.addFolder("F-junk-sub2", "deeper", "F-junk-sub");
      a.add({ id: "w1", parentFolderId: "F-work" });
      a.add({ id: "w2", parentFolderId: "F-work" });
      a.add({ id: "j1", parentFolderId: "F-junk-sub2" });
      a.add({ id: "d1", isDraft: true, parentFolderId: a.folderId("drafts") });
      a.add({ id: "i1" });
      await step();
      await step();
      expect(await engineIds()).toEqual(["i1", "w1", "w2"]);
      a.moveFolder("F-work", a.folderId("deleteditems"));
      for (let i = 0; i < 5; i++) await step(2 * HOUR());
      expect(await engineIds()).toEqual(["i1"]);
    });

    it("20 waiting batches: no list is asked; a pause is not a failure; two runs at once; the daily list makes no request", async () => {
      a.add({ id: "w1" });
      await step();
      await step();
      const connection = await link();
      await prisma.engineOutbox.createMany({
        data: Array.from({ length: 20 }, () => ({
          personId: connection.personId,
          connectionId: connection.id,
          kind: "batch",
          body: { items: [] },
          batchId: crypto.randomUUID(),
          nextTryAt: new Date(clock.getTime() + 10 * 24 * HOUR()),
        })),
      });
      const asked = a.calls.length;
      await step();
      expect(a.calls.length).toBe(asked);

      await prisma.engineOutbox.deleteMany();
      world.pauseMs = 90_000;
      await step();
      const reader = await readerOf("engine-a");
      expect(reader.tries).toBe(0);
      expect(reader.nextReadAt.getTime()).toBe(clock.getTime() + 90_000);
      expect(logged.join("\n")).not.toContain("Mail reader failed");
      world.pauseMs = 0;

      clock = new Date(clock.getTime() + 10 * MINUTE);
      const results = await Promise.all([
        runMailReader(
          connection.id,
          createRunClock(clock, () => 0, 200_000),
        ),
        runMailReader(
          connection.id,
          createRunClock(clock, () => 0, 200_000),
        ),
      ]);
      expect(results.filter((r) => r.ran)).toHaveLength(1);

      const before = a.calls.length;
      const feed = await mailFeed.listItems(
        {
          connectionId: connection.id,
          personId: connection.personId,
          userId: "engine-a",
          source: "microsoft_mail",
          sourceRowId: "engine-a",
        },
        null,
      );
      expect(feed.items.map((i) => i.itemId)).toContain("w1");
      expect(a.calls.length).toBe(before);
    });

    it("one message unreadable among ten: the nine are saved; retried after 2, 10, 30, 120 minutes, then given up with one log line; a change starts it afresh", async () => {
      for (let i = 1; i <= 9; i++) a.add({ id: `u${i}` });
      a.add({ id: "bad", parentFolderId: "F-unknown" });
      await step();
      await step();
      expect(await engineIds()).toHaveLength(9);
      const row = () =>
        prisma.engineMailItem.findFirstOrThrow({ where: { messageId: "bad" } });
      expect((await row()).tries).toBeGreaterThan(0);
      const waits: number[] = [];
      let last = (await row()).tries;
      for (let i = 0; i < 45; i++) {
        await step(5 * MINUTE);
        const now = (await row()).tries;
        if (now !== last) waits.push(i);
        last = now;
      }
      // The 3rd and 4th retries wait 30 and 120 minutes, in steps of 5.
      expect(waits).toHaveLength(3);
      expect(
        (waits[1] as number) - (waits[0] as number),
      ).toBeGreaterThanOrEqual(6);
      expect(
        (waits[2] as number) - (waits[1] as number),
      ).toBeGreaterThanOrEqual(24);
      const given = await row();
      expect(given.tries).toBeGreaterThanOrEqual(5);
      expect(given.due).toBe(0);
      const lines = logged.filter((l) => l.includes("given up"));
      expect(lines.length).toBeGreaterThanOrEqual(1);
      for (const line of lines) expect(line).not.toContain("example.invalid");
      // A later change, with the folder now known, starts it afresh.
      a.addFolder("F-unknown", "late", "F-root");
      a.now = clock.getTime();
      a.change("bad", { subject: "fixed" });
      await step();
      await step();
      expect(await engineIds()).toContain("bad");
      expect((await row()).tries).toBe(0);
    });

    it("a long 5xx outage gives up on no message; a 429 is thrown inside the budget; a page failing three times is asked with ids only", async () => {
      fill(a, 30);
      a.failures.push({
        match: (url, params) =>
          url === "/me/messages" && String(params.$select).includes("subject"),
        status: 500,
        times: 3,
      });
      await step();
      await step();
      for (let i = 0; i < 6; i++) await step(11 * MINUTE);
      expect(await engineIds()).toEqual(expectedIds(a));

      a.hidden.add("m001");
      a.now = clock.getTime();
      a.change("m001", { subject: "outage" });
      a.failures.push({
        match: (url) => url.startsWith("/me/messages/"),
        status: 500,
        times: 1000,
      });
      // The change of one message is listed, then its reads all fail.
      await prisma.engineMailItem.updateMany({
        where: { messageId: "m001" },
        data: { due: 1 },
      });
      for (let i = 0; i < 12; i++) await step(2 * HOUR());
      const failing = await prisma.engineMailItem.count({
        where: { tries: { gt: 0 } },
      });
      expect(failing).toBe(0);
      expect((await readerOf("engine-a")).tries).toBeGreaterThan(0);

      a.failures = [
        { match: (url) => url === "/me/messages", status: 429, times: 5 },
      ];
      world.thrownInside = [];
      await step(HOUR());
      expect(world.thrownInside).toContain(429);
    });

    it.each([
      ["day 45: the check reads no healthy new mail again", 45],
      ["day 400", 400],
    ])("%s", async (_name, days) => {
      fill(a, 30);
      await step();
      await step();
      expect(await engineIds()).toEqual(expectedIds(a));
      await step(days * 24 * HOUR());
      for (let i = 1; i <= 20; i++)
        a.add({ id: `n${i}`, received: clock.getTime() - i * MINUTE });
      await step();
      await step();
      expect(await engineIds()).toEqual(expectedIds(a));
      a.calls.length = 0;
      for (let i = 0; i < 8; i++) await step(2 * HOUR());
      // At least one whole check ran, started at the present.
      const checks = checkCalls(a);
      expect(checks.length).toBeGreaterThan(0);
      const first = /lt (\S+Z)/.exec(checks[0]!.params.$filter ?? "");
      expect(Date.parse(first?.[1] ?? "")).toBeGreaterThan(
        clock.getTime() - 16 * HOUR(),
      );
      expect(singleReads(a)).toEqual([]);
      expect(await engineIds()).toEqual(expectedIds(a));
    });

    it("mail that arrives during the check stays; a check stopped halfway goes on with its bound", async () => {
      fill(a, 20);
      await step();
      await step();
      a.pageLimit = 5;
      // Stop the check after its first page.
      stopCheckAt(3);
      await step(7 * HOUR());
      const stopped = JSON.parse(
        (await readerOf("engine-a")).checkCursor as string,
      );
      expect(stopped.startedAt).toBeGreaterThan(0);
      // New mail arrives, is read by the changes, and the check goes on later.
      a.now = clock.getTime();
      a.add({ id: "late-1", received: clock.getTime() });
      stopCheckAt(2);
      await step(HOUR());
      const again = JSON.parse(
        (await readerOf("engine-a")).checkCursor as string,
      );
      expect(again.startedAt).toBe(stopped.startedAt);
      expect(await engineIds()).toContain("late-1");
      a.beforeCall = null;
      a.calls.length = 0;
      for (let i = 0; i < 4; i++) await step(11 * MINUTE);
      expect((await readerOf("engine-a")).checkCursor).toBeNull();
      expect(a.calls.map((c) => c.url)).not.toContain("/me/messages/late-1");
      expect(singleReads(a)).toEqual([]);
      expect(await engineIds()).toEqual(expectedIds(a));
    });

    it("Graph fails in the middle of a run, five runs long: no message is given up", async () => {
      fill(a, 30);
      await step();
      await step();
      await prisma.engineMailItem.updateMany({ data: { due: 1 } });
      let reads = 0;
      a.beforeCall = ({ url }) => {
        if (!/^\/me\/messages\/[^/?]+$/.test(url)) return;
        if (++reads > 10)
          throw Object.assign(new Error("Graph fails"), { statusCode: 500 });
      };
      for (let i = 0; i < 6; i++) await step(3 * HOUR());
      const rows = await prisma.engineMailItem.findMany();
      expect(rows.filter((r) => r.tries > 0)).toEqual([]);
      expect(rows.filter((r) => r.due === 1).length).toBe(20);
      a.beforeCall = null;
      await step(3 * HOUR());
      await step(3 * HOUR());
      expect(await prisma.engineMailItem.count({ where: { due: 1 } })).toBe(0);
      expect(await engineIds()).toEqual(expectedIds(a));
    });

    it("one bad message among ten is given up after five tries, the nine are sent", async () => {
      a.add({ id: "bad" });
      for (let i = 1; i <= 9; i++) a.add({ id: `u${i}` });
      await step();
      await step();
      a.failures.push({
        match: (url) => url === "/me/messages/bad",
        status: 500,
        times: 1000,
      });
      await prisma.engineMailItem.updateMany({
        data: { due: 1, tries: 0, nextTryAt: null },
      });
      const row = () =>
        prisma.engineMailItem.findFirstOrThrow({ where: { messageId: "bad" } });
      // The others are read after it in every run, so its failures are its own.
      for (let i = 0; i < 45; i++) {
        await prisma.engineMailItem.updateMany({
          where: { messageId: { startsWith: "u" } },
          data: { due: 1 },
        });
        await step(5 * MINUTE);
      }
      const given = await row();
      expect(given.tries).toBe(5);
      expect(given.due).toBe(0);
      expect(await prisma.engineMailItem.count({ where: { due: 1 } })).toBe(0);
      expect(await engineIds()).toHaveLength(10);
    });

    it("a message that is always read alone and gets a 5xx loses no try and holds up nobody", async () => {
      for (let i = 1; i <= 9; i++) a.add({ id: `u${i}` });
      await step();
      await step();
      // Older than the change list's start: only ever read alone.
      a.add({
        id: "zlast",
        received: clock.getTime() - 5 * 24 * HOUR(),
        modified: clock.getTime() - 5 * 24 * HOUR(),
      });
      await step();
      await step();
      a.failures.push({
        match: (url) => url === "/me/messages/zlast",
        status: 500,
        times: 1000,
      });
      a.now = clock.getTime();
      for (let i = 1; i <= 9; i++) a.change(`u${i}`, { subject: `again ${i}` });
      await prisma.engineMailItem.updateMany({
        data: { due: 1, tries: 0, nextTryAt: null },
      });
      for (let i = 0; i < 10; i++) await step(3 * HOUR());
      const last = await prisma.engineMailItem.findFirstOrThrow({
        where: { messageId: "zlast" },
      });
      expect(last).toMatchObject({ tries: 0, due: 1 });
      expect(await prisma.engineMailItem.count({ where: { due: 1 } })).toBe(1);
      expect(
        engine
          .visibleItems((await link()).id)
          .filter((i) => i.title?.startsWith("again")),
      ).toHaveLength(9);
    });

    const reset = () =>
      Object.assign(new TypeError("fetch failed"), {
        cause: Object.assign(new Error("read ECONNRESET"), {
          code: "ECONNRESET",
        }),
      });
    const isRead = (url: string) => /^\/me\/messages\/[^/?]+$/.test(url);

    it("connection reset in the middle: the messages read before it are sent", async () => {
      fill(a, 30);
      let reads = 0;
      a.beforeCall = ({ url }) => {
        if (isRead(url) && ++reads > 5) throw reset();
      };
      await step();
      await step();
      expect((await engineIds()).length).toBeGreaterThanOrEqual(5);
      expect(
        await prisma.engineMailItem.count({ where: { tries: { gt: 0 } } }),
      ).toBe(0);
    });

    it("only network errors, five runs long: no message is given up", async () => {
      fill(a, 12);
      await step();
      await step();
      await prisma.engineMailItem.updateMany({ data: { due: 1 } });
      a.beforeCall = ({ url }) => {
        if (isRead(url)) throw reset();
      };
      for (let i = 0; i < 6; i++) await step(3 * HOUR());
      expect(
        await prisma.engineMailItem.count({ where: { tries: { gt: 0 } } }),
      ).toBe(0);
      a.beforeCall = null;
      for (let i = 0; i < 4; i++) await step(3 * HOUR());
      expect(await prisma.engineMailItem.count({ where: { due: 1 } })).toBe(0);
      expect(await engineIds()).toEqual(expectedIds(a));
    });

    it("one message that always resets among ten is given up after five tries, the nine are sent", async () => {
      a.add({ id: "bad" });
      for (let i = 1; i <= 9; i++) a.add({ id: `u${i}` });
      await step();
      await step();
      a.beforeCall = ({ url }) => {
        if (url === "/me/messages/bad") throw reset();
      };
      await prisma.engineMailItem.updateMany({
        data: { due: 1, tries: 0, nextTryAt: null },
      });
      for (let i = 0; i < 45; i++) {
        await prisma.engineMailItem.updateMany({
          where: { messageId: { startsWith: "u" } },
          data: { due: 1 },
        });
        await step(5 * MINUTE);
      }
      const bad = await prisma.engineMailItem.findFirstOrThrow({
        where: { messageId: "bad" },
      });
      expect(bad.tries).toBe(5);
      expect(bad.due).toBe(0);
      expect(await engineIds()).toHaveLength(10);
    });

    it("an expired sign-in, a 403 and a 429 on a message stop the read at the first one", async () => {
      fill(a, 12);
      await step();
      await step();
      for (const status of [401, 403, 429]) {
        await prisma.engineMailItem.updateMany({ data: { due: 1 } });
        a.failures = [{ match: isRead, status, times: 1000 }];
        const before = a.calls.filter((c) => isRead(c.url)).length;
        await step(3 * HOUR());
        expect(a.calls.filter((c) => isRead(c.url)).length - before).toBe(1);
        expect(
          await prisma.engineMailItem.count({ where: { tries: { gt: 0 } } }),
        ).toBe(0);
      }
    });

    it("an error of the mailbox is not an error of a message: the folder list failing gives up on no message; a short page with a link is not the end; a 404 of the mailbox deletes nothing", async () => {
      fill(a, 12);
      a.failures.push({
        match: (url) => url === "/me/mailFolders",
        status: 503,
        times: 1000,
      });
      for (let i = 0; i < 8; i++) await step(3 * HOUR());
      expect(
        await prisma.engineMailItem.count({ where: { tries: { gt: 0 } } }),
      ).toBe(0);
      expect(await engineIds()).toEqual([]);
      expect((await readerOf("engine-a")).tries).toBeGreaterThan(0);
      a.failures = [];
      for (let i = 0; i < 4; i++) await step(3 * HOUR());
      expect(await engineIds()).toEqual(expectedIds(a));

      // Pages shorter than asked for, with a link: the list goes on.
      await cleanup();
      for (const id of users) await seedUser(id);
      a = new FakeOutlook();
      a.pageLimit = 30;
      world.boxes.set("engine-a", a);
      fill(a, 80);
      for (let i = 0; i < 6; i++) await step(11 * MINUTE);
      expect(await engineIds()).toEqual(expectedIds(a));

      // A 404 that says the mailbox cannot be read.
      a.mailboxGone = true;
      await prisma.engineMailItem.updateMany({ data: { due: 1 } });
      for (let i = 0; i < 3; i++) await step(11 * MINUTE);
      expect(await engineIds()).toEqual(expectedIds(a));
      // A message that is gone, whatever code Graph gives for it.
      a.mailboxGone = false;
      a.notFoundCode = "ResourceNotFound";
      a.remove("m001");
      await prisma.engineMailItem.updateMany({
        where: { messageId: "m001" },
        data: { due: 1 },
      });
      for (let i = 0; i < 3; i++) await step(11 * MINUTE);
      expect(await engineIds()).toEqual(expectedIds(a));
      expect(await engineIds()).not.toContain("m001");
    });
  },
);

// The list requests of the check for permanent deletions.
function checkCalls(box: FakeOutlook) {
  return box.calls.filter(
    (c) =>
      c.url === "/me/messages" &&
      c.params.$select === "id,receivedDateTime,parentFolderId,changeKey",
  );
}

function singleReads(box: FakeOutlook) {
  return box.calls
    .map((c) => c.url)
    .filter((url) => /^\/me\/messages\/[^/?]+$/.test(url));
}

// Stops the run at the nth list request of the check, counted from now.
function stopCheckAt(nth: number) {
  let seen = 0;
  a.beforeCall = () => {
    const last = a.calls.at(-1);
    if (last && checkCalls(a).includes(last) && ++seen === nth)
      throw new Crash();
  };
}

function HOUR() {
  return 60 * MINUTE;
}

async function step(afterMs = 3 * MINUTE) {
  clock = new Date(clock.getTime() + afterMs);
  await runEngineSync(
    clock,
    createRunClock(clock, () => 0),
  );
  await runEngineMail(
    clock,
    createRunClock(clock, () => 0, 200_000),
  );
  await runEngineSync(
    clock,
    createRunClock(clock, () => 0),
  );
  for (const box of [a, b]) box.now = clock.getTime();
}

function fill(box: FakeOutlook, count: number) {
  for (let i = 1; i <= count; i++) {
    const id = `m${String(i).padStart(3, "0")}`;
    box.add({
      id,
      received: Date.parse("2026-12-20T10:00:00Z") - i * MINUTE,
      modified: Date.parse("2026-12-20T10:00:00Z"),
      cc: i % 7 === 0 ? ["cc@example.invalid"] : [],
      attachments:
        i % 10 === 0
          ? [
              {
                id: "1",
                name: `invoice-${id}.pdf`,
                contentType: "application/pdf",
                size: 5,
                isInline: false,
              },
              {
                id: "2",
                name: "pic.png",
                contentType: "image/png",
                size: 1,
                isInline: true,
              },
            ]
          : [],
    });
  }
}

function expectedIds(box: FakeOutlook) {
  return box
    .kept()
    .flatMap((m) => [
      m.id,
      ...m.attachments
        .filter((x) => !(x.isInline && x.contentType.startsWith("image/")))
        .map((_, i) => `${m.id}/file/${i + 1}`),
    ])
    .sort();
}

async function link() {
  return await prisma.engineConnection.findFirstOrThrow({
    where: { sourceRowId: "engine-a", retiredAt: null },
  });
}

async function engineIds() {
  const connections = await prisma.engineConnection.findMany({
    where: { sourceRowId: "engine-a", retiredAt: null },
  });
  return connections
    .flatMap((c) => engine.visibleItems(c.id))
    .map((i) => i.item_id)
    .sort();
}

async function outboxItemsSent() {
  return engine.ingestRequests().reduce((n, r) => n + r.body.items.length, 0);
}

async function readerOf(user: string) {
  const connection = await prisma.engineConnection.findFirstOrThrow({
    where: { sourceRowId: user, retiredAt: null },
  });
  return await prisma.engineMailReader.findUniqueOrThrow({
    where: { connectionId: connection.id },
  });
}

async function seedUser(id: string) {
  await prisma.user.create({ data: { id, email: `${id}@example.invalid` } });
  const account = await prisma.account.create({
    data: {
      userId: id,
      provider: "microsoft",
      providerAccountId: `${id}-microsoft`,
    },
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
  await prisma.user.deleteMany({ where: { id: { startsWith: "engine-" } } });
}

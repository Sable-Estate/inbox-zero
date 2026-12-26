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
  boxes: new Map<string, { gmail: unknown }>(),
  files: new Map<
    string,
    Buffer | "gone" | "too_large" | (() => ReadableStream<Uint8Array>)
  >(),
}));
vi.mock("@/utils/email/local-mail-sync-budget", async (importOriginal) => {
  const actual =
    await importOriginal<
      typeof import("@/utils/email/local-mail-sync-budget")
    >();
  return {
    ...actual,
    withLocalMailSyncBudget: async (
      _input: unknown,
      operation: (signal: AbortSignal) => Promise<unknown>,
    ) => await operation(new AbortController().signal),
  };
});
vi.mock("@/utils/email-account-client", () => ({
  getGmailClientForEmail: async ({
    emailAccountId,
  }: {
    emailAccountId: string;
  }) => {
    const box = world.boxes.get(emailAccountId);
    if (!box) throw new Error("token failure");
    return box.gmail;
  },
}));
vi.mock("@/utils/mcp/drive-read", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("@/utils/mcp/drive-read")>();
  return {
    ...actual,
    openDriveFile: async ({ itemId }: { itemId: string }) => {
      const found = world.files.get(itemId);
      if (found === "gone")
        throw new actual.DriveFileError("not_found", "Not found.", 404);
      if (found === "too_large")
        throw new actual.DriveFileError("too_large", "too large", 413);
      if (!found) throw new actual.DriveFileError("upstream", "down");
      const stream =
        typeof found === "function"
          ? found()
          : new ReadableStream<Uint8Array>({
              start(controller) {
                controller.enqueue(new Uint8Array(found));
                controller.close();
              },
            });
      return {
        emailAccount: {},
        stream,
        file: {
          id: itemId,
          name: `${itemId}.pdf`,
          mimeType: "application/pdf",
          size: typeof found === "function" ? undefined : found.length,
        },
      };
    },
  };
});

import prisma from "@/utils/prisma";
import { FakeEngine } from "@/__tests__/helpers/engine-fake";
import { FakeMailbox } from "@/__tests__/helpers/gmail-fake";
import { ensureEngineConnection } from "@/utils/engine/identity";
import { enqueueEngineItems } from "@/utils/engine/outbox";
import { runLane } from "@/utils/engine/outbox";
import { registerEngineFeed, unregisterEngineFeed } from "@/utils/engine/feed";
import { mailFeed } from "@/utils/engine/mail/mail-feed";
import { createRunClock } from "@/utils/engine/run-clock";
import {
  ProjectUnavailableError,
  ProjectRefusedError,
} from "@/utils/projects/access";
import {
  addItems,
  undoAddItems,
  addPerson,
  changeProject,
  createProject,
  deleteProject,
  leaveProject,
  listLeftShares,
  removeItem,
  removeLeftShare,
  retryItem,
  removePerson,
  takeOverProject,
  undoDeleteProject,
  undoRemoveItem,
} from "@/utils/projects/actions";
import { listProjectsFor, openCopy, readProject } from "@/utils/projects/read";
import {
  dropGoneShare,
  finishRemovalsOfLeaver,
  runProjectWorker,
} from "@/utils/projects/worker";
import { listProjectOutputs } from "@/utils/projects/outputs";
import { readFileBytes, readItemDetail } from "@/utils/projects/item";
import { runEngineSync } from "@/utils/engine/run";
import { mergeAccount } from "@/utils/user/merge-account";
import { createScopedLogger } from "@/utils/logger";
import { getProjectPerson } from "@/utils/projects/access";
import { assertPartialReassignSafe } from "@/utils/projects/merge";
import { ensurePerson } from "@/utils/engine/identity";

vi.setConfig({ testTimeout: 120_000 });

const users = ["pj-ana", "pj-ben", "pj-dana", "pj-eli"];
let engine: FakeEngine;
let logged: string[];
let ana: FakeMailbox;
let ben: FakeMailbox;

describe.skipIf(!process.env.RUN_DB_TESTS)("Project pages", () => {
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
    registerEngineFeed("gmail", mailFeed);
    registerEngineFeed("raven_drive", {
      listItems: async () => ({ items: [], nextCursor: null }),
      readItems: async () => [],
    });
    ana = new FakeMailbox();
    ben = new FakeMailbox();
    world.boxes = new Map([
      ["pj-ana", ana],
      ["pj-ben", ben],
    ]);
    world.files.clear();
    // Ana and Ben work for one organization, Dana for it too, Eli for another.
    await seedUser("pj-ana", "org-one");
    await seedUser("pj-ben", "org-one");
    await seedUser("pj-dana", "org-one");
    await seedUser("pj-eli", "org-two");
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    unregisterEngineFeed("gmail");
    unregisterEngineFeed("raven_drive");
  });
  afterAll(cleanup);

  it("two people: neither sees the other's project, item, file bytes or output, by list, link or id", async () => {
    await indexMail("pj-ana", ["m1"]);
    const { id } = await createProject("pj-ana", {
      name: "Harbor",
      kind: "project",
    });
    await addThread("pj-ana", id, "m1");
    await finish();
    const shown = await readProject("pj-ana", id);
    const shareId = shown.items[0].id;

    const { id: benId } = await createProject("pj-ben", {
      name: "Other",
      kind: "project",
    });
    expect((await listProjectsFor("pj-ben")).map((p) => p.id)).toEqual([benId]);
    await expect(readProject("pj-ben", id)).rejects.toThrow(
      ProjectUnavailableError,
    );
    await expect(openCopy("pj-ben", id, shareId)).rejects.toThrow(
      ProjectUnavailableError,
    );
    await expect(openCopy("pj-ben", benId, shareId)).rejects.toThrow(
      ProjectUnavailableError,
    );
    // Same message for an id that does not exist at all.
    await expect(readProject("pj-ben", "no-such")).rejects.toThrow(
      new ProjectUnavailableError().message,
    );
    // Outsider of another organization.
    await expect(readProject("pj-eli", id)).rejects.toThrow(
      ProjectUnavailableError,
    );
  });

  it("after Dana is added the same link works; after she is removed the next request fails, file bytes too", async () => {
    await indexFile("pj-ana", "f1");
    world.files.set("f1", Buffer.from("FILEBYTES"));
    const { id } = await createProject("pj-ana", {
      name: "Harbor",
      kind: "legal",
    });
    await addFile("pj-ana", id, "f1");
    await finish();
    const shareId = (await readProject("pj-ana", id)).items[0].id;
    await expect(openCopy("pj-dana", id, shareId)).rejects.toThrow(
      ProjectUnavailableError,
    );

    const { personId } = await addPerson("pj-ana", id, "pj-dana");
    expect((await openCopy("pj-dana", id, shareId)).copy.kind).toBe("file");
    expect((await readProject("pj-dana", id)).items).toHaveLength(1);

    await removePerson("pj-ana", id, personId);
    await expect(openCopy("pj-dana", id, shareId)).rejects.toThrow(
      ProjectUnavailableError,
    );
    await expect(readProject("pj-dana", id)).rejects.toThrow(
      ProjectUnavailableError,
    );
  });

  it("a colleague of another organization can't be added", async () => {
    const { id } = await createProject("pj-ana", {
      name: "Harbor",
      kind: "project",
    });
    await expect(addPerson("pj-ana", id, "pj-eli")).rejects.toThrow(
      ProjectRefusedError,
    );
    expect((await readProject("pj-ana", id)).members).toHaveLength(1);
  });

  it("a stop after each step ends in one copy or none", async () => {
    await indexMail("pj-ana", ["m1"]);
    for (let stopAt = 1; stopAt <= 5; stopAt++) {
      await prisma.projectItem.deleteMany();
      await prisma.projectCopy.deleteMany();
      engine.projects.shares.clear();
      engine.requests = [];
      const { id } = await createProject("pj-ana", {
        name: `P${stopAt}`,
        kind: "project",
      });
      await addThread("pj-ana", id, "m1");
      const before = engine.requests.length;
      engine.onRequest = (r) => {
        if (engine.requests.length - before === stopAt) {
          engine.onRequest = null;
          throw new Error("crash");
        }
        return;
      };
      await runProjectWorker({ budgetMs: 20_000 });
      engine.onRequest = null;
      await prisma.projectItem.updateMany({
        data: { leaseUntil: null, nextTryAt: new Date(0) },
      });
      await finish();
      expect(
        await prisma.projectItem.count({ where: { state: "ready" } }),
      ).toBe(1);
      expect(await prisma.projectCopy.count()).toBe(1);
      expect(engine.projects.copiesOf(id)).toHaveLength(1);
    }
  });

  it("share removed and confirmed while the copy is being written: no copy stays", async () => {
    await indexMail("pj-ana", ["m1"]);
    const { id } = await createProject("pj-ana", {
      name: "Harbor",
      kind: "project",
    });
    await addThread("pj-ana", id, "m1");
    let once = true;
    await runProjectWorker({
      budgetMs: 20_000,
      readContent: async (row) => {
        // The owner takes the share out and the engine's queue is confirmed
        // while the content is being read.
        if (once && row.shareId) {
          once = false;
          engine.projects.shares.get(row.shareId)!.removed = true;
          engine.projects.queue.add(row.shareId);
        }
        return {
          kind: "email",
          meta: {
            subject: "s",
            from: [],
            to: [],
            cc: [],
            date: new Date().toISOString(),
            people: [],
          },
          threadId: "t",
          attachments: [],
          html: null,
          text: "x",
          inline: [],
        };
      },
    });
    await finish();
    expect(await prisma.projectCopy.count()).toBe(0);
    // The adder is told why, instead of the row going without a word.
    const rows = await prisma.projectItem.findMany();
    expect(rows.map((r) => [r.state, r.failReason, r.shareId])).toEqual([
      ["failed", "removed", null],
    ]);
    expect((await readProject("pj-ana", id)).items[0].failReason).toBe(
      "removed",
    );
    expect(engine.projects.queue.size).toBe(0);
  });

  it("copy fails: share gone, nobody was told it is shared", async () => {
    await indexFile("pj-ana", "f1");
    world.files.set("f1", "too_large");
    const { id } = await createProject("pj-ana", {
      name: "Harbor",
      kind: "project",
    });
    await addFile("pj-ana", id, "f1");
    await finish();
    const row = await prisma.projectItem.findFirstOrThrow();
    expect(row.state).toBe("failed");
    expect(row.failReason).toBe("too_large");
    expect(row.shareId).toBeNull();
    expect(engine.projects.copiesOf(id)).toHaveLength(0);
    expect(await prisma.projectCopy.count()).toBe(0);
    const shown = await readProject("pj-ana", id);
    expect(shown.items.map((i) => i.state)).toEqual(["failed"]);
  });

  it("two clicks at once: one copy", async () => {
    await indexMail("pj-ana", ["m1"]);
    const { id } = await createProject("pj-ana", {
      name: "Harbor",
      kind: "project",
    });
    await Promise.all([
      addThread("pj-ana", id, "m1"),
      addThread("pj-ana", id, "m1"),
    ]);
    await Promise.all([
      runProjectWorker({ budgetMs: 20_000 }),
      runProjectWorker({ budgetMs: 20_000 }),
    ]);
    await finish();
    expect(await prisma.projectItem.count({ where: { kind: "email" } })).toBe(
      1,
    );
    expect(await prisma.projectCopy.count({ where: { kind: "email" } })).toBe(
      1,
    );
    expect(
      engine.projects.copiesOf(id).filter((s) => s.itemId === "m1"),
    ).toHaveLength(1);
  });

  it("not indexed yet: Adding for the adder, nothing for others, then ready", async () => {
    ana.add({ id: "fresh", threadId: "t-fresh" });
    const { id } = await createProject("pj-ana", {
      name: "Harbor",
      kind: "project",
    });
    await addPerson("pj-ana", id, "pj-dana");
    await addThread("pj-ana", id, "fresh");
    // Engine does not know the mail and the worker cannot reach it yet.
    engine.forced.push({
      status: 404,
      code: "not_found",
      match: (r) => r.path.endsWith("/shares"),
    });
    await runProjectWorker({ budgetMs: 10_000 });
    expect((await readProject("pj-ana", id)).items.map((i) => i.state)).toEqual(
      ["adding"],
    );
    expect((await readProject("pj-dana", id)).items).toEqual([]);
    engine.forced.length = 0;
    await finish();
    expect(
      (await readProject("pj-dana", id)).items.map((i) => i.state),
    ).toEqual(["ready"]);
  });

  it("an email from 14 months ago", async () => {
    ana.add({
      id: "old",
      threadId: "t-old",
      internalDate: Date.now() - 14 * 30 * 24 * 3600 * 1000,
    });
    const { id } = await createProject("pj-ana", {
      name: "Harbor",
      kind: "project",
    });
    await addThread("pj-ana", id, "old");
    await finish();
    expect((await readProject("pj-ana", id)).items.map((i) => i.state)).toEqual(
      ["ready"],
    );
    expect(engine.projects.copiesOf(id)).toHaveLength(1);
  });

  it("Bcc is never stored", async () => {
    await indexMail("pj-ana", ["m1"]);
    const { id } = await createProject("pj-ana", {
      name: "Harbor",
      kind: "project",
    });
    await addThread("pj-ana", id, "m1");
    await finish();
    const copy = await prisma.projectCopy.findFirstOrThrow({
      where: { kind: "email" },
    });
    expect(JSON.stringify(copy)).not.toContain("hidden@example.invalid");
    expect(copy.text).toContain("BODYWORD");
  });

  it("Undo of item and project within the minute; after it the bytes are gone, then confirmed", async () => {
    await indexMail("pj-ana", ["m1", "m2"]);
    const { id } = await createProject("pj-ana", {
      name: "Harbor",
      kind: "project",
    });
    await addThread("pj-ana", id, "m1");
    await addThread("pj-ana", id, "m2");
    await finish();
    const [a, b] = (await readProject("pj-ana", id)).items;
    const t0 = new Date();
    const removedA = await removeItem("pj-ana", id, a.id, t0);
    expect((await readProject("pj-ana", id)).items).toHaveLength(1);
    expect(
      (await undoRemoveItem("pj-ana", id, removedA.undoId!, t0)).restored,
    ).toBe(true);
    expect((await readProject("pj-ana", id)).items).toHaveLength(2);

    await removeItem("pj-ana", id, b.id, new Date(Date.now() - 61_000));
    await finish();
    expect(engine.projects.copiesOf(id)).toHaveLength(1);
    expect(await prisma.projectCopy.count({ where: { shareId: b.id } })).toBe(
      0,
    );
    expect(engine.projects.confirmed.has(b.id)).toBe(true);
    expect(engine.projects.queue.size).toBe(0);

    await deleteProject("pj-ana", id, t0);
    await expect(readProject("pj-ana", id)).rejects.toThrow(
      ProjectUnavailableError,
    );
    expect((await undoDeleteProject("pj-ana", id, t0)).restored).toBe(true);
    expect((await readProject("pj-ana", id)).items).toHaveLength(1);
    await deleteProject("pj-ana", id, new Date(Date.now() - 61_000));
    await finish();
    expect(engine.projects.subjects.size).toBe(0);
    expect(await prisma.projectCopy.count()).toBe(0);
  });

  it("owner leaving: another member takes over; what was added stays unless taken out", async () => {
    await indexMail("pj-ana", ["m1"]);
    const { id } = await createProject("pj-ana", {
      name: "Harbor",
      kind: "project",
    });
    await addPerson("pj-ana", id, "pj-ben");
    await addThread("pj-ana", id, "m1");
    await finish();
    await leaveProject("pj-ana", id, { takeOut: false });
    const afterLeave = await readProject("pj-ben", id);
    expect(afterLeave.needsOwner).toBe(true);
    expect(afterLeave.items).toHaveLength(1);
    await takeOverProject("pj-ben", id);
    await changeProject("pj-ben", id, { archived: true });
    expect((await readProject("pj-ben", id)).archived).toBe(true);
  });

  it("leaving the company keeps it; a deleted user's go", async () => {
    await indexMail("pj-ana", ["m1"]);
    const { id } = await createProject("pj-ana", {
      name: "Harbor",
      kind: "project",
    });
    await addPerson("pj-ana", id, "pj-ben");
    await addPerson("pj-ana", id, "pj-dana");
    await addThread("pj-ana", id, "m1");
    await finish();
    const ana = await getProjectPerson("pj-ana");

    await prisma.member.deleteMany({ where: { emailAccountId: "pj-ana" } });
    await sync();
    expect(engine.projects.leftPeople.has(ana!.personId)).toBe(true);
    expect(engine.removedPeople.has(ana!.personId)).toBe(false);
    const kept = await readProject("pj-ben", id);
    expect(kept.items.map((i) => i.state)).toEqual(["ready"]);
    expect(kept.needsOwner).toBe(true);
    expect(await prisma.projectCopy.count()).toBe(1);

    // Ben shares a mail of his own, then his user is deleted: it goes with him.
    await indexMail("pj-ben", ["b1"]);
    await addItems("pj-ben", id, {
      kind: "thread",
      emailAccountId: "pj-ben",
      id: "t-b1",
    });
    await finish();
    expect((await readProject("pj-ben", id)).items).toHaveLength(2);
    await prisma.member.deleteMany({ where: { emailAccountId: "pj-ben" } });
    await prisma.emailAccount.deleteMany({ where: { id: "pj-ben" } });
    await prisma.user.delete({ where: { id: "pj-ben" } });
    await sync();
    await finish();
    const left = await prisma.projectItem.findMany({
      where: { projectId: id },
    });
    expect(left.map((r) => r.itemId)).toEqual(["m1"]);
    expect(await prisma.projectCopy.count()).toBe(1);
  });

  it("merging two sign-ins keeps the projects: only the old one known", async () => {
    await indexMail("pj-ana", ["m1"]);
    const { id } = await createProject("pj-ben", {
      name: "Harbor",
      kind: "project",
    });
    const oldPerson = await getProjectPerson("pj-ben");
    await merge("pj-ben", "pj-dana");
    const now = await getProjectPerson("pj-dana");
    expect(now!.personId).toBe(oldPerson!.personId);
    expect((await readProject("pj-dana", id)).ownerId).toBe(
      oldPerson!.personId,
    );
  });

  it("merging two sign-ins keeps the projects: both known", async () => {
    await indexMail("pj-ana", ["m1"]);
    const { id } = await createProject("pj-ana", {
      name: "Harbor",
      kind: "project",
    });
    await addPerson("pj-ana", id, "pj-ben");
    await addThread("pj-ana", id, "m1");
    await finish();
    const { id: other } = await createProject("pj-ben", {
      name: "Mine",
      kind: "legal",
    });
    const dana = await getProjectPerson("pj-dana");
    const ben = await getProjectPerson("pj-ben");
    await merge("pj-ben", "pj-dana");
    await sync();
    // Dana is in Ben's projects and owns the one Ben owned; Ben left.
    expect((await readProject("pj-dana", id)).items).toHaveLength(1);
    expect(
      await prisma.projectItem.count({ where: { personId: ben!.personId } }),
    ).toBe(0);
    expect((await readProject("pj-dana", other)).ownerId).toBe(dana!.personId);
    expect(engine.projects.leftPeople.has(ben!.personId)).toBe(true);
  });

  it.each([
    "waiting",
    "shared",
    "stored",
  ] as const)("merging two sign-ins finishes an item that was %s", async (state) => {
    await indexMail("pj-ben", ["m1"]);
    await getProjectPerson("pj-dana");
    const { id } = await createProject("pj-ben", {
      name: "Mine",
      kind: "project",
    });
    await addThread("pj-ben", id, "m1");
    if (state !== "waiting") {
      await runProjectWorker({
        budgetMs: 20_000,
        readContent: async () => {
          throw new Error("stopped here");
        },
      });
    }
    if (state === "stored") {
      await finish();
      await prisma.projectItem.updateMany({ data: { state: "stored" } });
    }
    expect((await prisma.projectItem.findFirstOrThrow()).state).toBe(state);

    await merge("pj-ben", "pj-dana");
    await sync();
    await finish();

    const rows = await prisma.projectItem.findMany();
    expect(rows.map((r) => [r.state, r.failReason])).toEqual([["ready", null]]);
    const shown = await readProject("pj-dana", id);
    expect(shown.items).toHaveLength(1);
    expect(shown.items[0].state).toBe("ready");
  });

  describe("removal after two sign-ins became one", () => {
    // Ben added an item to Ana's project; Ben's sign-in is merged into Dana's.
    // The share is still Ben's old person's, not Dana's.
    async function mergedWithOneItem() {
      await indexMail("pj-ben", ["m1"]);
      await getProjectPerson("pj-dana");
      const { id } = await createProject("pj-ana", {
        name: "Harbor",
        kind: "project",
      });
      await addPerson("pj-ana", id, "pj-ben");
      await addThread("pj-ben", id, "m1");
      await finish();
      await merge("pj-ben", "pj-dana");
      await sync();
      const [item] = (await readProject("pj-dana", id)).items;
      return { id, shareId: item.id };
    }

    it("a sharer whose sign-in is gone has no name; the page words it", async () => {
      const { id } = await mergedWithOneItem();
      await prisma.enginePerson.updateMany({
        where: { userId: "pj-dana", retiredAt: null },
        data: { userId: "pj-gone" },
      });
      const shown = await readProject("pj-ana", id);
      expect(shown.items[0].sharedBy.name).toBeNull();
    });

    it("the share is withdrawn by the person who owns it", async () => {
      const { id, shareId } = await mergedWithOneItem();
      await removeItem("pj-dana", id, shareId, new Date(Date.now() - 61_000));
      await finish();
      expect(engine.projects.copiesOf(id)).toHaveLength(0);
      expect(await prisma.projectItem.count()).toBe(0);
      expect(await prisma.projectCopy.count()).toBe(0);
    });

    it("a share that still stands keeps the row and the bytes; after the last try the row says so", async () => {
      const { id, shareId } = await mergedWithOneItem();
      engine.forced.push({
        status: 403,
        code: "forbidden",
        match: (r) => r.method === "DELETE" && r.path.startsWith("/v1/shares/"),
      });
      await removeItem("pj-dana", id, shareId, new Date(Date.now() - 61_000));
      await runProjectWorker({ budgetMs: 20_000 });
      const waiting = await prisma.projectItem.findFirstOrThrow();
      expect(waiting.hiddenAt).not.toBeNull();
      expect(await prisma.projectCopy.count()).toBe(1);
      await finish();
      const shown = await readProject("pj-dana", id);
      expect(shown.items).toHaveLength(1);
      expect(shown.items[0].failReason).toBe("removal_failed");
      expect(await prisma.projectCopy.count()).toBe(1);
      expect(engine.projects.copiesOf(id)).toHaveLength(1);
    });

    it("a list that cannot be read is no proof that the share is gone", async () => {
      const { id, shareId } = await mergedWithOneItem();
      engine.forced.push(
        {
          status: 403,
          code: "forbidden",
          match: (r) => r.path === "/v1/shares/mine",
        },
        {
          status: 404,
          code: "not_found",
          match: (r) =>
            r.method === "DELETE" && r.path.startsWith("/v1/shares/"),
        },
      );
      await removeItem("pj-dana", id, shareId, new Date(Date.now() - 61_000));
      await finish();
      expect(await prisma.projectCopy.count()).toBe(1);
      expect(engine.projects.copiesOf(id)).toHaveLength(1);
      expect((await readProject("pj-dana", id)).items[0].failReason).toBe(
        "removal_failed",
      );
    });

    it("an answer that never changes ends after a day, with the row saying so", async () => {
      const { id, shareId } = await mergedWithOneItem();
      engine.forced.push({
        status: 401,
        code: "invalid_credentials",
        match: (r) => r.method === "DELETE" && r.path.startsWith("/v1/shares/"),
      });
      await removeItem(
        "pj-dana",
        id,
        shareId,
        new Date(Date.now() - 25 * 3_600_000),
      );
      await finish();
      const shown = await readProject("pj-dana", id);
      expect(shown.items).toHaveLength(1);
      expect(shown.items[0].failReason).toBe("removal_failed");
      expect(await prisma.projectCopy.count()).toBe(1);
    });

    it("a rate limit or a refused key is a wait, not an answer: the item stays hidden", async () => {
      const { id, shareId } = await mergedWithOneItem();
      engine.forced.push({
        status: 429,
        code: "rate_limited",
        match: (r) => r.method === "DELETE" && r.path.startsWith("/v1/shares/"),
      });
      await removeItem("pj-dana", id, shareId, new Date(Date.now() - 61_000));
      await finish();
      const row = await prisma.projectItem.findFirstOrThrow();
      expect(row.hiddenAt).not.toBeNull();
      expect(await prisma.projectCopy.count()).toBe(1);
    });

    it("Try again on a failed item does not give up its share before it is withdrawn", async () => {
      const { id, shareId } = await mergedWithOneItem();
      const [row] = await prisma.projectItem.findMany();
      await prisma.projectItem.update({
        where: { id: row.id },
        data: { state: "failed", failReason: "unlinked" },
      });
      engine.forced.push({
        status: 429,
        code: "rate_limited",
        match: (r) => r.method === "DELETE" && r.path.startsWith("/v1/shares/"),
      });
      await expect(retryItem("pj-dana", id, row.id)).rejects.toThrow(
        ProjectRefusedError,
      );
      expect(
        (await prisma.projectItem.findUniqueOrThrow({ where: { id: row.id } }))
          .shareId,
      ).toBe(shareId);
      engine.forced.length = 0;
      await retryItem("pj-dana", id, row.id);
      expect(engine.projects.copiesOf(id)).toHaveLength(0);
    });

    it("an item that failed after the merge withdraws its share as the person who made it", async () => {
      const { id, shareId } = await mergedWithOneItem();
      await prisma.projectItem.updateMany({
        data: { state: "failed", failReason: "unlinked" },
      });
      await finish();
      expect(engine.projects.copiesOf(id)).toHaveLength(0);
      expect(await prisma.projectCopy.count({ where: { shareId } })).toBe(0);
    });

    describe("a share the engine does not take back from a retired person", () => {
      async function failedAfterMerge() {
        const made = await mergedWithOneItem();
        const retired = await prisma.enginePerson.findFirstOrThrow({
          where: { userId: "pj-dana", retiredAt: { not: null } },
        });
        await prisma.projectItem.updateMany({
          data: { state: "failed", failReason: "unlinked" },
        });
        engine.forced.push({
          status: 403,
          code: "forbidden",
          match: (r) =>
            r.method === "DELETE" &&
            r.path.startsWith("/v1/shares/") &&
            r.person === retired.id,
        });
        return made;
      }

      const deleteShare = (r: { method: string; path: string }) =>
        r.method === "DELETE" && r.path.startsWith("/v1/shares/");

      it("is tried for a day, then the row says so and keeps the share, tried once a day until the engine lets go", async () => {
        const { id, shareId } = await failedAfterMerge();
        await finish();
        let row = await prisma.projectItem.findFirstOrThrow();
        expect(row.shareId).toBe(shareId);
        expect(row.standingSince).not.toBeNull();
        expect(engine.projects.copiesOf(id)).toHaveLength(1);

        await prisma.projectItem.update({
          where: { id: row.id },
          data: { standingSince: new Date(Date.now() - 25 * 3_600_000) },
        });
        await finish();
        row = await prisma.projectItem.findFirstOrThrow();
        expect(row.shareId).toBe(shareId);
        expect(row.failReason).toBe("withdraw_failed");
        expect(row.state).toBe("failed");
        expect(await prisma.projectCopy.count()).toBe(0);
        expect(engine.projects.copiesOf(id)).toHaveLength(1);
        expect(row.nextTryAt.getTime()).toBeGreaterThan(
          Date.now() + 23 * 3_600_000,
        );

        // Not before the day is over.
        const tried = engine.requests.filter(deleteShare).length;
        await runProjectWorker({ budgetMs: 20_000 });
        expect(engine.requests.filter(deleteShare).length).toBe(tried);

        // A day later the engine lets go.
        engine.forced.length = 0;
        await prisma.projectItem.update({
          where: { id: row.id },
          data: { nextTryAt: new Date(Date.now() - 1000) },
        });
        await runProjectWorker({ budgetMs: 20_000 });
        row = await prisma.projectItem.findFirstOrThrow();
        expect(row.shareId).toBeNull();
        expect(row.standingSince).toBeNull();
        expect(row.failReason).toBe("removed");
        expect(engine.projects.copiesOf(id)).toHaveLength(0);
      });

      it("a refusal that is tried again each time also ends after a day", async () => {
        const { id, shareId } = await mergedWithOneItem();
        await prisma.projectItem.updateMany({
          data: { state: "failed", failReason: "unlinked" },
        });
        engine.forced.push({
          status: 503,
          code: "unavailable",
          match: deleteShare,
        });
        await finish();
        let row = await prisma.projectItem.findFirstOrThrow();
        expect(row.standingSince).not.toBeNull();
        expect(row.failReason).toBe("unlinked");
        await prisma.projectItem.update({
          where: { id: row.id },
          data: { standingSince: new Date(Date.now() - 25 * 3_600_000) },
        });
        await finish();
        row = await prisma.projectItem.findFirstOrThrow();
        expect(row.failReason).toBe("withdraw_failed");
        expect(row.shareId).toBe(shareId);
        expect(engine.projects.copiesOf(id)).toHaveLength(1);
      });

      it("Try again before the day, after it and once the engine lets go", async () => {
        const { id, shareId } = await failedAfterMerge();
        const [row] = await prisma.projectItem.findMany();
        await expect(retryItem("pj-dana", id, row.id)).rejects.toThrow(
          ProjectRefusedError,
        );
        await prisma.projectItem.update({
          where: { id: row.id },
          data: { standingSince: new Date(Date.now() - 25 * 3_600_000) },
        });
        await finish();
        await expect(retryItem("pj-dana", id, row.id)).rejects.toThrow(
          ProjectRefusedError,
        );
        const kept = await prisma.projectItem.findUniqueOrThrow({
          where: { id: row.id },
        });
        expect(kept.shareId).toBe(shareId);
        expect(kept.state).toBe("failed");
        engine.forced.length = 0;
        await retryItem("pj-dana", id, row.id);
        const again = await prisma.projectItem.findUniqueOrThrow({
          where: { id: row.id },
        });
        expect(again.state).toBe("waiting");
        expect(again.shareId).toBeNull();
        expect(again.standingSince).toBeNull();
        expect(engine.projects.copiesOf(id)).toHaveLength(0);
      });

      it("a share the engine lists as removed meanwhile leaves the row saying so", async () => {
        const { id, shareId } = await failedAfterMerge();
        await prisma.projectItem.updateMany({
          data: {
            failReason: "withdraw_failed",
            standingSince: new Date(Date.now() - 25 * 3_600_000),
          },
        });
        const share = engine.projects.shares.get(shareId);
        (
          engine.projects as unknown as { removeShare: (s: unknown) => void }
        ).removeShare(share);
        await finish();
        const row = await prisma.projectItem.findFirstOrThrow();
        expect(row.state).toBe("failed");
        expect(row.shareId).toBeNull();
        expect(row.failReason).toBe("removed");
        expect(engine.projects.copiesOf(id)).toHaveLength(0);
      });

      it("Remove on such a row that the engine still refuses keeps the row and the share", async () => {
        const { id } = await failedAfterMerge();
        const [row] = await prisma.projectItem.findMany();
        await prisma.projectItem.update({
          where: { id: row.id },
          data: {
            failReason: "withdraw_failed",
            standingSince: new Date(Date.now() - 25 * 3_600_000),
          },
        });
        await removeItem("pj-dana", id, row.id, new Date(Date.now() - 61_000));
        await finish();
        let kept = await prisma.projectItem.findUniqueOrThrow({
          where: { id: row.id },
        });
        expect(kept.hiddenAt).toBeNull();
        expect(kept.shareId).toBe(row.shareId);
        // Not asked again on its own; the next Remove, once the engine lets
        // go, withdraws the share.
        engine.forced.length = 0;
        await finish();
        kept = await prisma.projectItem.findUniqueOrThrow({
          where: { id: row.id },
        });
        expect(kept.shareId).toBe(row.shareId);
        await removeItem("pj-dana", id, row.id, new Date(Date.now() - 61_000));
        await finish();
        expect(await prisma.projectItem.count()).toBe(0);
        expect(engine.projects.copiesOf(id)).toHaveLength(0);
      });

      it("joining two sign-ins is not held up by such a row", async () => {
        await indexMail("pj-ben", ["m1"]);
        await getProjectPerson("pj-dana");
        const { id } = await createProject("pj-ana", {
          name: "Harbor",
          kind: "project",
        });
        await addPerson("pj-ana", id, "pj-ben");
        await addThread("pj-ben", id, "m1");
        await finish();
        await prisma.projectItem.updateMany({
          data: {
            state: "failed",
            failReason: "withdraw_failed",
            standingSince: new Date(Date.now() - 25 * 3_600_000),
          },
        });
        const before = await prisma.projectItem.findFirstOrThrow();
        await merge("pj-ben", "pj-dana");
        const after = await prisma.projectItem.findFirstOrThrow();
        expect(after.personId).not.toBe(before.personId);
        expect(after.shareId).toBe(before.shareId);
      });

      it("a row that changed meanwhile keeps its copy", async () => {
        await mergedWithOneItem();
        const row = await prisma.projectItem.findFirstOrThrow();
        await prisma.projectItem.update({
          where: { id: row.id },
          data: { state: "ready" },
        });
        expect(
          await dropGoneShare({
            ...row,
            state: "failed",
            failReason: "unlinked",
          }),
        ).toBe(true);
        expect(await prisma.projectCopy.count()).toBe(1);
        expect((await prisma.projectItem.findFirstOrThrow()).shareId).toBe(
          row.shareId,
        );
      });

      it("a row whose removal gave up is not asked for again on its own", async () => {
        const { id, shareId } = await mergedWithOneItem();
        await prisma.projectItem.updateMany({
          data: {
            state: "failed",
            failReason: "removal_failed",
            nextTryAt: new Date(Date.now() - 1000),
          },
        });
        engine.forced.length = 0;
        const tried = engine.requests.filter(deleteShare).length;
        await runProjectWorker({ budgetMs: 20_000 });
        expect(engine.requests.filter(deleteShare).length).toBe(tried);
        const row = await prisma.projectItem.findFirstOrThrow();
        expect(row.shareId).toBe(shareId);
        expect(row.failReason).toBe("removal_failed");
        expect(engine.projects.copiesOf(id)).toHaveLength(1);
      });

      it("a row whose removal gave up stops saying so once its share is gone", async () => {
        const { shareId } = await mergedWithOneItem();
        await prisma.projectItem.updateMany({
          data: { state: "failed", failReason: "removal_failed" },
        });
        const row = await prisma.projectItem.findFirstOrThrow();
        engine.forced.length = 0;
        expect(await dropGoneShare(row)).toBe(true);
        const after = await prisma.projectItem.findFirstOrThrow();
        expect(after.shareId).toBeNull();
        expect(after.failReason).toBe("removed");

        await prisma.projectItem.update({
          where: { id: row.id },
          data: { shareId, failReason: "removal_failed" },
        });
        const share = engine.projects.shares.get(shareId);
        (
          engine.projects as unknown as { removeShare: (s: unknown) => void }
        ).removeShare(share);
        await finish();
        const swept = await prisma.projectItem.findFirstOrThrow();
        expect(swept.shareId).toBeNull();
        expect(swept.failReason).toBe("removed");
      });

      it("a row that changed meanwhile is not written when the engine still refuses", async () => {
        await failedAfterMerge();
        const row = await prisma.projectItem.findFirstOrThrow();
        await prisma.projectItem.update({
          where: { id: row.id },
          data: { state: "ready" },
        });
        expect(
          await dropGoneShare({
            ...row,
            state: "failed",
            failReason: "unlinked",
          }),
        ).toBe(false);
        const after = await prisma.projectItem.findFirstOrThrow();
        expect(after.standingSince).toBeNull();
        expect(after.nextTryAt.getTime()).toBe(row.nextTryAt.getTime());
      });

      it("Try again says why it cannot while the share still stands", async () => {
        const { id } = await failedAfterMerge();
        const row = await prisma.projectItem.findFirstOrThrow();
        await expect(retryItem("pj-dana", id, row.id)).rejects.toThrow(
          ProjectRefusedError,
        );
        expect((await prisma.projectItem.findFirstOrThrow()).state).toBe(
          "failed",
        );
      });
    });

    it("a share the engine no longer has ends the removal", async () => {
      const { id, shareId } = await mergedWithOneItem();
      const share = engine.projects.shares.get(shareId);
      (
        engine.projects as unknown as { removeShare: (s: unknown) => void }
      ).removeShare(share);
      await removeItem("pj-dana", id, shareId, new Date(Date.now() - 61_000));
      await finish();
      expect(await prisma.projectItem.count()).toBe(0);
      expect(await prisma.projectCopy.count()).toBe(0);
    });
  });

  it("merging two sign-ins is not held up by an item that cannot be read; it fails with its reason", async () => {
    await indexMail("pj-ben", ["m1"]);
    await getProjectPerson("pj-dana");
    const { id } = await createProject("pj-ben", {
      name: "Mine",
      kind: "project",
    });
    await addThread("pj-ben", id, "m1");
    await runProjectWorker({
      budgetMs: 20_000,
      readContent: async () => {
        throw new Error("stopped here");
      },
    });
    world.boxes.delete("pj-ben");
    await prisma.projectItem.updateMany({ data: { tries: 3 } });
    await merge("pj-ben", "pj-dana");
    const rows = await prisma.projectItem.findMany();
    expect(rows.map((r) => [r.state, r.failReason])).toEqual([
      ["failed", "unlinked"],
    ]);
  });

  it("merging two sign-ins while the engine is down fails nothing: a stored item stays stored", async () => {
    await indexMail("pj-ben", ["m1"]);
    await getProjectPerson("pj-dana");
    const { id } = await createProject("pj-ben", {
      name: "Mine",
      kind: "project",
    });
    await addThread("pj-ben", id, "m1");
    await finish();
    await prisma.projectItem.updateMany({
      data: { state: "stored", tries: 4 },
    });
    engine.down = 503;
    await expect(merge("pj-ben", "pj-dana")).rejects.toThrow(
      ProjectRefusedError,
    );
    engine.down = null;
    expect((await prisma.projectItem.findFirstOrThrow()).state).toBe("stored");
  });

  it("merging two sign-ins: an item the engine never gets to know ends, with the engine answering", async () => {
    await indexMail("pj-ben", ["m1"]);
    await getProjectPerson("pj-dana");
    const { id } = await createProject("pj-ben", {
      name: "Mine",
      kind: "project",
    });
    await addThread("pj-ben", id, "m1");
    engine.forced.push({
      status: 404,
      code: "not_found",
      match: (r) => r.method === "POST" && r.path.endsWith("/shares"),
    });
    await prisma.projectItem.updateMany({ data: { tries: 3 } });
    await merge("pj-ben", "pj-dana");
    expect((await prisma.projectItem.findFirstOrThrow()).failReason).toBe(
      "unlinked",
    );
  });

  it("merging two sign-ins finishes a removal that waited for its Undo", async () => {
    await indexMail("pj-ben", ["m1"]);
    await getProjectPerson("pj-dana");
    const { id } = await createProject("pj-ben", {
      name: "Mine",
      kind: "project",
    });
    await addThread("pj-ben", id, "m1");
    await runProjectWorker({
      budgetMs: 20_000,
      readContent: async () => {
        throw new Error("stopped here");
      },
    });
    const row = await prisma.projectItem.findFirstOrThrow();
    expect(row.state).toBe("shared");
    await removeItem("pj-ben", id, row.id);
    await merge("pj-ben", "pj-dana");
    await sync();
    await finish();
    expect(await prisma.projectItem.count()).toBe(0);
    expect(engine.projects.copiesOf(id)).toHaveLength(0);
  });

  it("outputs: only the reader's own, with a source among the items they added", async () => {
    await indexMail("pj-ana", ["m1", "m2"]);
    const { id } = await createProject("pj-ana", {
      name: "Harbor",
      kind: "project",
    });
    await addPerson("pj-ana", id, "pj-ben");
    await addThread("pj-ana", id, "m1");
    await finish();
    const output = (userId: string, messageId: string, key: string) =>
      prisma.savedOutput.create({
        data: {
          userId,
          title: key,
          text: "made-up text",
          requestKey: key,
          madeAt: new Date(),
          sources: {
            create: {
              order: 0,
              kind: "EMAIL",
              messageId,
              emailAccountId: userId,
            },
          },
        },
      });
    await output("pj-ana", "m1", "mine-in");
    await output("pj-ana", "m2", "mine-out");
    await output("pj-ben", "m1", "bens");
    expect(
      (await listProjectOutputs("pj-ana", id)).map((o) => o.title),
    ).toEqual(["mine-in"]);
    expect(await listProjectOutputs("pj-ben", id)).toEqual([]);
    await prisma.savedOutput.deleteMany({
      where: { userId: { startsWith: "pj-" } },
    });
  });

  it("a thread added again adds only what is new; archive hides it from the main list", async () => {
    await indexMail("pj-ana", ["m1"]);
    const { id } = await createProject("pj-ana", {
      name: "Harbor",
      kind: "legal",
    });
    const first = await addItems("pj-ana", id, {
      kind: "thread",
      emailAccountId: "pj-ana",
      id: "t-m1",
    });
    expect(first).toMatchObject({ added: 1, known: 0 });
    await finish();
    // A new mail arrives in the same conversation, and a draft in it.
    ana.add({ id: "m1b", threadId: "t-m1" });
    ana.add({ id: "m1d", threadId: "t-m1", labelIds: ["DRAFT"] });
    ana.add({ id: "m1s", threadId: "t-m1", labelIds: ["SPAM"] });
    const again = await addItems("pj-ana", id, {
      kind: "thread",
      emailAccountId: "pj-ana",
      id: "t-m1",
    });
    expect(again).toMatchObject({ added: 1, known: 1 });
    await finish();
    expect((await readProject("pj-ana", id)).items).toHaveLength(2);
    expect(engine.projects.copiesOf(id)).toHaveLength(2);

    expect(
      (await listProjectsFor("pj-ana")).map((p) => [
        p.name,
        p.kind,
        p.archived,
        p.items,
      ]),
    ).toEqual([["Harbor", "legal", false, 2]]);
    await changeProject("pj-ana", id, { archived: true });
    expect((await listProjectsFor("pj-ana"))[0].archived).toBe(true);
    await changeProject("pj-ana", id, { archived: false });
    expect((await listProjectsFor("pj-ana"))[0].archived).toBe(false);
    await expect(
      changeProject("pj-ben", id, { archived: true }),
    ).rejects.toThrow(ProjectUnavailableError);
  });

  it("Undo of an adding takes out only the rows that adding made or brought back", async () => {
    await indexMail("pj-ana", ["m1"]);
    const { id } = await createProject("pj-ana", {
      name: "Harbor",
      kind: "project",
    });
    const first = await addThread("pj-ana", id, "m1");
    expect(first.rowIds).toHaveLength(1);
    await finish();
    ana.add({ id: "m1b", threadId: "t-m1" });
    const again = await addThread("pj-ana", id, "m1");
    expect(again).toMatchObject({ added: 1, known: 1 });
    // The mail that was there before is in itemIds, but not in rowIds.
    expect(again.itemIds).toHaveLength(2);
    expect(again.rowIds).toHaveLength(1);
    expect(again.rowIds).not.toContain(first.rowIds[0]);
    const open = () =>
      prisma.projectItem.count({ where: { projectId: id, hiddenAt: null } });

    // Another person's Undo changes nothing.
    await expect(undoAddItems("pj-ben", id, again.rowIds)).rejects.toThrow(
      ProjectUnavailableError,
    );
    expect(await open()).toBe(2);
    await undoAddItems("pj-ana", id, again.rowIds);
    expect(await open()).toBe(1);
    expect(
      await prisma.projectItem.count({
        where: { id: first.rowIds[0], hiddenAt: null },
      }),
    ).toBe(1);
    // One that is already gone is no error.
    await undoAddItems("pj-ana", id, again.rowIds);
    expect(await open()).toBe(1);

    // Added again while its minute lasts, the removed row is brought back and
    // belongs to this adding; an adding that finds everything there has none.
    const back = await addThread("pj-ana", id, "m1");
    expect(back.rowIds).toHaveLength(1);
    expect(await open()).toBe(2);
    const repeat = await addThread("pj-ana", id, "m1");
    expect(repeat.rowIds).toEqual([]);
    expect(await open()).toBe(2);
  });

  it("attachments come along as items of their own; inline pictures stay with the mail", async () => {
    ana.add({
      id: "att1",
      threadId: "t-att1",
      attachments: [{ name: "plan.pdf" }, { name: "logo.png", inline: true }],
      html: '<p>Hi</p><img src="cid:x"><script>alert(1)</script>',
    });
    await enqueueEngineItems({
      source: "gmail",
      sourceRowId: "pj-ana",
      items: [
        {
          item_id: "att1",
          kind: "email",
          version: 1,
          op: "upsert",
          title: "t",
        },
        {
          item_id: "att1/file/1",
          kind: "file",
          version: 1,
          op: "upsert",
          title: "plan.pdf",
        },
      ],
    });
    await sendAll("pj-ana", "gmail");
    const { id } = await createProject("pj-ana", {
      name: "Harbor",
      kind: "project",
    });
    await addPerson("pj-ana", id, "pj-ben");
    await addThread("pj-ana", id, "att1");
    await finish();
    const shown = await readProject("pj-ben", id);
    expect(shown.items.map((i) => [i.kind, i.parentOf])).toEqual(
      expect.arrayContaining([
        ["email", null],
        ["file", "att1"],
      ]),
    );
    const mail = shown.items.find((i) => i.kind === "email")!;
    const detail = await readItemDetail("pj-ben", id, mail.id);
    expect(
      detail.kind === "email" && detail.attachments.map((a) => a.name),
    ).toEqual(["plan.pdf"]);
    expect(detail.kind === "email" && detail.html).toContain("data:image/");
    const file = shown.items.find((i) => i.kind === "file")!;
    const bytes = await readFileBytes("pj-ben", id, file.id);
    expect((await drain(bytes.stream)).toString()).toContain("ATTACHMENTBYTES");
  });

  describe("repairs after the first review", () => {
    it("merging into a sign-in without an organization moves the old one's projects over", async () => {
      await seedUser("pj-pia", null);
      await ensurePerson("pj-pia", new Date());
      const { id } = await createProject("pj-ben", {
        name: "Alone",
        kind: "legal",
      });
      const ben = await getProjectPerson("pj-ben");
      await merge("pj-ben", "pj-pia");
      await sync();
      expect(engine.projects.subjects.has(id)).toBe(true);
      const pia = await getProjectPerson("pj-pia");
      expect(pia!.personId).toBe(ben!.personId);
      expect((await readProject("pj-pia", id)).ownerId).toBe(ben!.personId);
    });

    it("merging that fails in the database leaves the old sign-in as it was", async () => {
      const { id } = await createProject("pj-ben", {
        name: "Mine",
        kind: "project",
      });
      const before = await getProjectPerson("pj-ben");
      await expect(
        mergeAccount({
          sourceAccountId: "no-such-account",
          sourceUserId: "pj-ben",
          targetUserId: "pj-dana",
          email: "x@example.invalid",
          name: null,
          logger: createScopedLogger("test"),
        }),
      ).rejects.toThrow();
      const after = await prisma.enginePerson.findFirst({
        where: { userId: "pj-ben", retiredAt: null },
      });
      expect(after?.id).toBe(before!.personId);
      expect((await readProject("pj-ben", id)).name).toBe("Mine");
    });

    it("one row that cannot be written does not hold up the others", async () => {
      await indexMail("pj-ana", ["m1", "m2"]);
      const { id } = await createProject("pj-ana", {
        name: "Harbor",
        kind: "project",
      });
      await addThread("pj-ana", id, "m1");
      await addThread("pj-ana", id, "m2");
      const real = prisma.projectCopy.create.bind(prisma.projectCopy);
      let failed = 0;
      const spy = vi.spyOn(prisma.projectCopy, "create").mockImplementation(((
        args: never,
      ) => {
        failed++;
        if (failed === 1)
          return Promise.reject(new Error("made-up database refusal"));
        return real(args);
      }) as never);
      await runProjectWorker({ budgetMs: 20_000 });
      spy.mockRestore();
      expect(
        await prisma.projectItem.count({ where: { state: "ready" } }),
      ).toBe(1);
      await finish();
      expect(
        await prisma.projectItem.count({ where: { state: "ready" } }),
      ).toBe(2);
    });

    it("a NUL character in an email does not make the copy fail", async () => {
      ana.add({ id: "nul", threadId: "t-nul", bodyText: "before\u0000after" });
      await enqueueEngineItems({
        source: "gmail",
        sourceRowId: "pj-ana",
        items: [
          {
            item_id: "nul",
            kind: "email",
            version: 1,
            op: "upsert",
            title: "t",
          },
        ],
      });
      await sendAll("pj-ana", "gmail");
      const { id } = await createProject("pj-ana", {
        name: "Harbor",
        kind: "project",
      });
      await addThread("pj-ana", id, "nul");
      await finish();
      const copy = await prisma.projectCopy.findFirstOrThrow({
        where: { kind: "email" },
      });
      expect(copy.text).toBe("beforeafter");
    });

    it("leaving while an item is being added: the share stays and the copy is kept", async () => {
      await indexMail("pj-ana", ["m1"]);
      const { id } = await createProject("pj-ana", {
        name: "Harbor",
        kind: "project",
      });
      await addPerson("pj-ana", id, "pj-ben");
      await addThread("pj-ana", id, "m1");
      let left = false;
      await runProjectWorker({
        budgetMs: 20_000,
        readContent: async (row) => {
          if (!left) {
            left = true;
            await leaveProject("pj-ana", id, { takeOut: false });
          }
          const { readItemContent } = await import("@/utils/projects/content");
          return await readItemContent(row);
        },
      });
      await finish();
      expect(engine.projects.copiesOf(id)).toHaveLength(1);
      expect(
        (await readProject("pj-ben", id)).items.map((i) => i.state),
      ).toEqual(["ready"]);
      expect(await prisma.projectCopy.count()).toBe(1);
    });

    it("a deleted project whose minute is over is finished before its owner leaves", async () => {
      await indexMail("pj-ana", ["m1"]);
      const { id } = await createProject("pj-ana", {
        name: "Harbor",
        kind: "project",
      });
      await addPerson("pj-ana", id, "pj-ben");
      await addThread("pj-ana", id, "m1");
      await finish();
      await deleteProject("pj-ana", id, new Date(Date.now() - 61_000));
      await prisma.member.deleteMany({ where: { emailAccountId: "pj-ana" } });
      await sync();
      await finish();
      await expect(readProject("pj-ben", id)).rejects.toThrow(
        ProjectUnavailableError,
      );
      expect(await prisma.projectHidden.count()).toBe(0);
      expect(engine.projects.subjects.has(id)).toBe(false);
    });

    it("removing an item while its share is being asked for leaves no share behind", async () => {
      await indexMail("pj-ana", ["m1"]);
      const { id } = await createProject("pj-ana", {
        name: "Harbor",
        kind: "project",
      });
      await addThread("pj-ana", id, "m1");
      const row = await prisma.projectItem.findFirstOrThrow();
      let removed = false;
      engine.onRequest = async (r) => {
        if (!removed && r.path.endsWith("/shares") && r.method === "POST") {
          removed = true;
          await removeItem("pj-ana", id, row.id, new Date(Date.now() - 61_000));
        }
      };
      await runProjectWorker({ budgetMs: 20_000 });
      engine.onRequest = null;
      await finish();
      expect(engine.projects.copiesOf(id)).toHaveLength(0);
      expect(await prisma.projectItem.count()).toBe(0);
      expect(await prisma.projectCopy.count()).toBe(0);
    });

    it("adding an item again within the minute of Undo keeps it", async () => {
      await indexMail("pj-ana", ["m1"]);
      const { id } = await createProject("pj-ana", {
        name: "Harbor",
        kind: "project",
      });
      await addThread("pj-ana", id, "m1");
      await finish();
      const [item] = (await readProject("pj-ana", id)).items;
      await removeItem("pj-ana", id, item.id);
      const again = await addThread("pj-ana", id, "m1");
      expect(again.added).toBe(1);
      await prisma.projectItem.updateMany({
        data: { removeAt: new Date(Date.now() - 1000) },
      });
      await finish();
      expect(
        (await readProject("pj-ana", id)).items.map((i) => i.state),
      ).toEqual(["ready"]);
      expect(engine.projects.copiesOf(id)).toHaveLength(1);
    });

    it("an item added again after its removal was due, but before it was told, gets a new life", async () => {
      await indexMail("pj-ana", ["m1"]);
      const { id } = await createProject("pj-ana", {
        name: "Harbor",
        kind: "project",
      });
      await addThread("pj-ana", id, "m1");
      await finish();
      const [item] = (await readProject("pj-ana", id)).items;
      await removeItem("pj-ana", id, item.id, new Date(Date.now() - 120_000));
      const again = await addThread("pj-ana", id, "m1");
      expect(again.added).toBe(1);
      await finish();
      expect(
        (await readProject("pj-ana", id)).items.map((i) => i.state),
      ).toEqual(["ready"]);
      expect(engine.projects.copiesOf(id)).toHaveLength(1);
    });

    it("a person who left the company and is deleted later is erased with what they shared", async () => {
      await indexMail("pj-ana", ["m1"]);
      const { id } = await createProject("pj-ana", {
        name: "Harbor",
        kind: "project",
      });
      await addPerson("pj-ana", id, "pj-ben");
      await addPerson("pj-ana", id, "pj-dana");
      await addThread("pj-ana", id, "m1");
      await finish();
      const person = await getProjectPerson("pj-ana");
      await prisma.member.deleteMany({ where: { emailAccountId: "pj-ana" } });
      await sync();
      expect(engine.projects.leftPeople.has(person!.personId)).toBe(true);
      expect(await prisma.projectCopy.count()).toBe(1);
      await prisma.emailAccount.deleteMany({ where: { id: "pj-ana" } });
      await prisma.user.delete({ where: { id: "pj-ana" } });
      await sync();
      await finish();
      expect(engine.removedPeople.has(person!.personId)).toBe(true);
      expect(await prisma.projectCopy.count()).toBe(0);
      expect((await readProject("pj-ben", id)).items).toEqual([]);
    });

    it("attachments are made for an email that is still there, and not for one removed meanwhile", async () => {
      ana.add({
        id: "att2",
        threadId: "t-att2",
        attachments: [{ name: "a.pdf" }],
      });
      await enqueueEngineItems({
        source: "gmail",
        sourceRowId: "pj-ana",
        items: [
          {
            item_id: "att2",
            kind: "email",
            version: 1,
            op: "upsert",
            title: "t",
          },
          {
            item_id: "att2/file/1",
            kind: "file",
            version: 1,
            op: "upsert",
            title: "a.pdf",
          },
        ],
      });
      await sendAll("pj-ana", "gmail");
      const { id } = await createProject("pj-ana", {
        name: "Harbor",
        kind: "project",
      });
      await addThread("pj-ana", id, "att2");
      let removed = false;
      await runProjectWorker({
        budgetMs: 20_000,
        readContent: async (row) => {
          if (!removed && row.itemId === "att2") {
            removed = true;
            await removeItem(
              "pj-ana",
              id,
              row.id,
              new Date(Date.now() - 61_000),
            );
          }
          const { readItemContent } = await import("@/utils/projects/content");
          return await readItemContent(row);
        },
      });
      await finish();
      expect(await prisma.projectItem.count()).toBe(0);
      expect(engine.projects.copiesOf(id)).toHaveLength(0);
    });

    it("removing an email takes its attachments with it, and Undo brings both back", async () => {
      ana.add({
        id: "att3",
        threadId: "t-att3",
        attachments: [{ name: "b.pdf" }],
      });
      await enqueueEngineItems({
        source: "gmail",
        sourceRowId: "pj-ana",
        items: [
          {
            item_id: "att3",
            kind: "email",
            version: 1,
            op: "upsert",
            title: "t",
          },
          {
            item_id: "att3/file/1",
            kind: "file",
            version: 1,
            op: "upsert",
            title: "b.pdf",
          },
        ],
      });
      await sendAll("pj-ana", "gmail");
      const { id } = await createProject("pj-ana", {
        name: "Harbor",
        kind: "project",
      });
      await addThread("pj-ana", id, "att3");
      await finish();
      const mailItem = (await readProject("pj-ana", id)).items.find(
        (i) => i.kind === "email",
      )!;
      const t0 = new Date();
      const removal = await removeItem("pj-ana", id, mailItem.id, t0);
      expect((await readProject("pj-ana", id)).items).toEqual([]);
      expect(
        (await undoRemoveItem("pj-ana", id, removal.undoId!, t0)).restored,
      ).toBe(true);
      expect((await readProject("pj-ana", id)).items).toHaveLength(2);
    });

    it("Undo fails, and says so, once the worker holds the item", async () => {
      await indexMail("pj-ana", ["m1"]);
      const { id } = await createProject("pj-ana", {
        name: "Harbor",
        kind: "project",
      });
      await addThread("pj-ana", id, "m1");
      await finish();
      const [item] = (await readProject("pj-ana", id)).items;
      const t0 = new Date(Date.now() - 59_900);
      const removal = await removeItem("pj-ana", id, item.id, t0);
      await prisma.projectItem.updateMany({
        data: { leaseUntil: new Date(Date.now() + 60_000) },
      });
      expect(
        (await undoRemoveItem("pj-ana", id, removal.undoId!, new Date()))
          .restored,
      ).toBe(false);
    });

    it("leaving that the engine refuses takes nothing out", async () => {
      await indexMail("pj-ana", ["m1"]);
      const { id } = await createProject("pj-ana", {
        name: "Harbor",
        kind: "project",
      });
      await addPerson("pj-ana", id, "pj-ben");
      await addThread("pj-ana", id, "m1");
      await finish();
      engine.forced.push({
        status: 503,
        code: "storage_unavailable",
        match: (r) => r.method === "DELETE" && r.path.includes("/members/"),
      });
      await expect(
        leaveProject("pj-ana", id, { takeOut: true }),
      ).rejects.toThrow();
      engine.forced.length = 0;
      await prisma.projectItem.updateMany({ data: { removeAt: new Date(0) } });
      await finish();
      expect((await readProject("pj-ana", id)).items).toHaveLength(1);
      expect(engine.projects.copiesOf(id)).toHaveLength(1);
    });

    it("a removal whose person has left the company does not block the others", async () => {
      await indexMail("pj-ana", ["m1"]);
      await indexMail("pj-ben", ["b1"]);
      const { id } = await createProject("pj-ben", {
        name: "Harbor",
        kind: "project",
      });
      await addPerson("pj-ben", id, "pj-ana");
      await addThread("pj-ana", id, "m1");
      await addItems("pj-ben", id, {
        kind: "thread",
        emailAccountId: "pj-ben",
        id: "t-b1",
      });
      await finish();
      const items = (await readProject("pj-ben", id)).items;
      const anas = items.find((i) => i.sharedBy.name === "pj-ana")!;
      const bens = items.find((i) => i.sharedBy.name === "pj-ben")!;
      await removeItem("pj-ana", id, anas.id, new Date(Date.now() - 61_000));
      await prisma.member.deleteMany({ where: { emailAccountId: "pj-ana" } });
      await sync();
      await removeItem("pj-ben", id, bens.id, new Date(Date.now() - 61_000));
      await finish();
      expect(engine.projects.copiesOf(id).map((c) => c.itemId)).not.toContain(
        "b1",
      );
      expect(
        await prisma.projectCopy.count({ where: { shareId: bens.id } }),
      ).toBe(0);
    });

    it("a picture used a thousand times does not swell the page past a fixed limit", async () => {
      await prisma.projectCopy.create({
        data: {
          shareId: "big-share",
          kind: "email",
          complete: true,
          meta: {
            subject: "s",
            from: [],
            to: [],
            cc: [],
            date: new Date().toISOString(),
          },
          html: '<img src="cid:p">'.repeat(1000),
        },
      });
      await prisma.projectCopyPart.create({
        data: {
          shareId: "big-share",
          kind: "inline",
          name: "p",
          seq: 0,
          mime: "image/png",
          data: Buffer.alloc(4 * 1024 * 1024),
        },
      });
      const { id } = await createProject("pj-ana", {
        name: "Harbor",
        kind: "project",
      });
      const link = await ensureEngineConnection({
        source: "gmail",
        sourceRowId: "pj-ana",
      });
      const person = await getProjectPerson("pj-ana");
      await prisma.projectItem.create({
        data: {
          personId: person!.personId,
          projectId: id,
          connectionId: link!.connectionId,
          itemId: "x",
          source: "gmail",
          kind: "email",
          state: "ready",
          shareId: "big-share",
        },
      });
      engine.projects.shares.set("big-share", {
        id: "big-share",
        subjectId: id,
        orgId: "org-one",
        sharerId: person!.personId,
        connectionId: link!.connectionId,
        itemId: "x",
        sharedAt: new Date().toISOString(),
        removed: false,
      } as never);
      const detail = await readItemDetail("pj-ana", id, "big-share");
      expect(
        detail.kind === "email" && (detail.html ?? "").length,
      ).toBeLessThan(40 * 1024 * 1024);
    });
  });

  describe("repairs after the second review", () => {
    it("merging keeps what the old sign-in shared through every later sync", async () => {
      await indexMail("pj-ben", ["b1"]);
      const { id } = await createProject("pj-dana", {
        name: "Harbor",
        kind: "project",
      });
      await addPerson("pj-dana", id, "pj-ben");
      await addItems("pj-ben", id, {
        kind: "thread",
        emailAccountId: "pj-ben",
        id: "t-b1",
      });
      await finish();
      const ben = await getProjectPerson("pj-ben");
      await merge("pj-ben", "pj-dana");
      for (let i = 0; i < 4; i++) {
        await sync();
        await finish();
      }
      expect(engine.removedPeople.has(ben!.personId)).toBe(false);
      expect((await readProject("pj-dana", id)).items).toHaveLength(1);
      expect(await prisma.projectCopy.count()).toBe(1);
    });

    it("merging into a sign-in of another organization is refused while the old one has projects", async () => {
      const { id } = await createProject("pj-ben", {
        name: "Harbor",
        kind: "project",
      });
      // The survivor's organization is the earlier one, so the old one's would change.
      await prisma.member.updateMany({
        where: { emailAccountId: "pj-eli" },
        data: { createdAt: new Date("2020-01-01") },
      });
      await expect(merge("pj-ben", "pj-eli")).rejects.toThrow(
        ProjectRefusedError,
      );
      expect((await readProject("pj-ben", id)).name).toBe("Harbor");
      expect(engine.projects.subjects.has(id)).toBe(true);
    });

    async function mailWithAttachment(messageId: string) {
      ana.add({
        id: messageId,
        threadId: `t-${messageId}`,
        attachments: [{ name: "x.pdf" }],
      });
      await enqueueEngineItems({
        source: "gmail",
        sourceRowId: "pj-ana",
        items: [
          {
            item_id: messageId,
            kind: "email",
            version: 1,
            op: "upsert",
            title: "t",
          },
          {
            item_id: `${messageId}/file/1`,
            kind: "file",
            version: 1,
            op: "upsert",
            title: "x.pdf",
          },
        ],
      });
      await sendAll("pj-ana", "gmail");
    }

    it("adding an email again within the minute of Undo brings its attachments back too", async () => {
      await mailWithAttachment("att4");
      const { id } = await createProject("pj-ana", {
        name: "Harbor",
        kind: "project",
      });
      await addThread("pj-ana", id, "att4");
      await finish();
      const mailItem = (await readProject("pj-ana", id)).items.find(
        (i) => i.kind === "email",
      )!;
      await removeItem("pj-ana", id, mailItem.id);
      await addThread("pj-ana", id, "att4");
      await prisma.projectItem.updateMany({
        data: { removeAt: new Date(Date.now() - 1000) },
      });
      await finish();
      expect(
        (await readProject("pj-ana", id)).items.map((i) => i.kind).sort(),
      ).toEqual(["email", "file"]);
    });

    it("Undo of an email does not bring back an attachment that was removed on purpose", async () => {
      await mailWithAttachment("att5");
      const { id } = await createProject("pj-ana", {
        name: "Harbor",
        kind: "project",
      });
      await addThread("pj-ana", id, "att5");
      await finish();
      const items = (await readProject("pj-ana", id)).items;
      const file = items.find((i) => i.kind === "file")!;
      const mailItem = items.find((i) => i.kind === "email")!;
      const t0 = new Date();
      await removeItem("pj-ana", id, file.id, t0);
      const removal = await removeItem(
        "pj-ana",
        id,
        mailItem.id,
        new Date(t0.getTime() + 10_000),
      );
      expect(
        (await undoRemoveItem("pj-ana", id, removal.undoId!, t0)).restored,
      ).toBe(true);
      expect(
        (await readProject("pj-ana", id)).items.map((i) => i.kind),
      ).toEqual(["email"]);
    });

    it("a removal the engine refuses while the share stands keeps the copy and says so on the row", async () => {
      await indexMail("pj-ana", ["m1"]);
      const { id } = await createProject("pj-ana", {
        name: "Harbor",
        kind: "project",
      });
      await addThread("pj-ana", id, "m1");
      await finish();
      const [item] = (await readProject("pj-ana", id)).items;
      engine.forced.push({
        status: 404,
        code: "not_found",
        match: (r) => r.method === "DELETE" && r.path.startsWith("/v1/shares/"),
      });
      await removeItem("pj-ana", id, item.id, new Date(Date.now() - 61_000));
      await finish();
      expect((await readProject("pj-ana", id)).items[0]).toMatchObject({
        failReason: "removal_failed",
      });
      expect(await prisma.projectCopy.count()).toBe(1);
    });

    it("a NUL character in a subject or an attachment name does not stop an item", async () => {
      ana.add({
        id: "nul2",
        threadId: "t-nul2",
        subject: "sub\u0000ject",
        attachments: [{ name: "a\u0000b.pdf" }],
      });
      await enqueueEngineItems({
        source: "gmail",
        sourceRowId: "pj-ana",
        items: [
          {
            item_id: "nul2",
            kind: "email",
            version: 1,
            op: "upsert",
            title: "t",
          },
          {
            item_id: "nul2/file/1",
            kind: "file",
            version: 1,
            op: "upsert",
            title: "ab.pdf",
          },
        ],
      });
      await sendAll("pj-ana", "gmail");
      const { id } = await createProject("pj-ana", {
        name: "Harbor",
        kind: "project",
      });
      await addThread("pj-ana", id, "nul2");
      await finish();
      const shown = await readProject("pj-ana", id);
      expect(shown.items.map((i) => i.state)).toEqual(["ready", "ready"]);
      expect(shown.items.map((i) => i.title).sort()).toEqual([
        "ab.pdf",
        "subject",
      ]);
    });
  });

  describe("repairs after the third review", () => {
    it("a merge that would change the survivor's organization is refused while the survivor has projects", async () => {
      const { id } = await createProject("pj-dana", {
        name: "Harbor",
        kind: "project",
      });
      // The old sign-in joined organization two long before the survivor joined one.
      await prisma.member.updateMany({
        where: { emailAccountId: "pj-eli" },
        data: { createdAt: new Date("2020-01-01") },
      });
      await expect(merge("pj-eli", "pj-dana")).rejects.toThrow(
        ProjectRefusedError,
      );
      expect((await readProject("pj-dana", id)).name).toBe("Harbor");
      expect(await prisma.user.count({ where: { id: "pj-eli" } })).toBe(1);
    });

    it("a mailbox that moves to another sign-in is refused when it would cost the old one its organization and projects", async () => {
      const { id } = await createProject("pj-ana", {
        name: "Harbor",
        kind: "project",
      });
      const account = await prisma.account.create({
        data: {
          userId: "pj-ana",
          provider: "google",
          providerAccountId: "pj-ana2-google",
        },
      });
      await prisma.emailAccount.create({
        data: {
          id: "pj-ana2",
          email: "pj-ana2@example.invalid",
          userId: "pj-ana",
          accountId: account.id,
        },
      });
      await expect(
        assertPartialReassignSafe({
          sourceUserId: "pj-ana",
          targetUserId: "pj-dana",
          emailAccountId: "pj-ana",
        }),
      ).rejects.toThrow(ProjectRefusedError);
      // The one without a membership may go.
      await expect(
        assertPartialReassignSafe({
          sourceUserId: "pj-ana",
          targetUserId: "pj-dana",
          emailAccountId: "pj-ana2",
        }),
      ).resolves.toBeUndefined();
      expect((await readProject("pj-ana", id)).name).toBe("Harbor");
      await prisma.emailAccount.deleteMany({ where: { id: "pj-ana2" } });
    });

    it("a merge while the engine is off still hands the person over, and refuses only a clash", async () => {
      await createProject("pj-ben", { name: "Harbor", kind: "project" });
      const ben = await getProjectPerson("pj-ben");
      settings.ENGINE_URL = undefined;
      // Both have an active person: the survivor's would clash.
      await getProjectPerson("pj-dana");
      await ensurePerson("pj-dana", new Date());
      await expect(merge("pj-ben", "pj-dana")).rejects.toThrow(
        ProjectRefusedError,
      );
      await prisma.enginePerson.deleteMany({ where: { userId: "pj-dana" } });
      await merge("pj-ben", "pj-dana");
      settings.ENGINE_URL = "http://engine.invalid";
      const moved = await prisma.enginePerson.findUniqueOrThrow({
        where: { id: ben!.personId },
      });
      expect(moved.userId).toBe("pj-dana");
      await sync();
      expect(engine.removedPeople.has(ben!.personId)).toBe(false);
    });

    it("what a merged sign-in still shared in a project it had left can be listed and removed", async () => {
      await indexMail("pj-ben", ["b1"]);
      const { id } = await createProject("pj-ana", {
        name: "Harbor",
        kind: "project",
      });
      await addPerson("pj-ana", id, "pj-ben");
      await addItems("pj-ben", id, {
        kind: "thread",
        emailAccountId: "pj-ben",
        id: "t-b1",
      });
      await finish();
      await leaveProject("pj-ben", id, { takeOut: false });
      await getProjectPerson("pj-dana");
      await merge("pj-ben", "pj-dana");
      await sync();
      const left = await listLeftShares("pj-dana");
      expect(left).toHaveLength(1);
      await removeLeftShare("pj-dana", left[0].shareId);
      await prisma.projectItem.updateMany({
        data: { nextTryAt: new Date(0), leaseUntil: null },
      });
      await finish();
      expect(await prisma.projectCopy.count()).toBe(0);
      expect(await listLeftShares("pj-dana")).toEqual([]);
    });

    it("pressing Remove twice on an email still lets Undo bring back the email and its attachments", async () => {
      ana.add({
        id: "att6",
        threadId: "t-att6",
        attachments: [{ name: "x.pdf" }],
      });
      await enqueueEngineItems({
        source: "gmail",
        sourceRowId: "pj-ana",
        items: [
          {
            item_id: "att6",
            kind: "email",
            version: 1,
            op: "upsert",
            title: "t",
          },
          {
            item_id: "att6/file/1",
            kind: "file",
            version: 1,
            op: "upsert",
            title: "x.pdf",
          },
        ],
      });
      await sendAll("pj-ana", "gmail");
      const { id } = await createProject("pj-ana", {
        name: "Harbor",
        kind: "project",
      });
      await addThread("pj-ana", id, "att6");
      await finish();
      const mailItem = (await readProject("pj-ana", id)).items.find(
        (i) => i.kind === "email",
      )!;
      const t0 = new Date();
      const first = await removeItem("pj-ana", id, mailItem.id, t0);
      await expect(
        removeItem("pj-ana", id, mailItem.id, new Date(t0.getTime() + 5000)),
      ).rejects.toThrow(ProjectUnavailableError);
      expect(
        (await undoRemoveItem("pj-ana", id, first.undoId!, t0)).restored,
      ).toBe(true);
      expect((await readProject("pj-ana", id)).items).toHaveLength(2);
    });
  });

  it("the count in the list is the size of the set the page shows", async () => {
    await indexMail("pj-ana", ["m1", "m2", "m3"]);
    await indexFile("pj-ana", "f1");
    world.files.set("f1", Buffer.from("FILEBYTES"));
    const { id } = await createProject("pj-ana", {
      name: "Harbor",
      kind: "project",
    });
    await addPerson("pj-ana", id, "pj-ben");
    await addThread("pj-ana", id, "m1");
    await addThread("pj-ana", id, "m2");
    await addFile("pj-ana", id, "f1");
    await finish();
    // m2's share is removed at the engine while our row still says ready.
    const m2 = await prisma.projectItem.findFirstOrThrow({
      where: { itemId: "m2" },
    });
    const share = engine.projects.shares.get(m2.shareId as string);
    if (share) share.removed = true;
    // m3 is added but its copy is not ready: only the adder sees it.
    await addThread("pj-ana", id, "m3");
    await prisma.projectItem.updateMany({
      where: { itemId: "m3" },
      data: { nextTryAt: new Date(Date.now() + 3_600_000) },
    });
    for (const user of ["pj-ana", "pj-ben"]) {
      const listed = (await listProjectsFor(user)).find((p) => p.id === id);
      const page = await readProject(user, id);
      expect(listed?.items).toBe(page.items.length);
    }
    expect((await listProjectsFor("pj-ben"))[0].items).toBe(2);
    expect((await listProjectsFor("pj-ana"))[0].items).toBe(3);
  });

  it("adding the same item twice at once answers already added", async () => {
    await indexMail("pj-ana", ["m1"]);
    const { id } = await createProject("pj-ana", {
      name: "Harbor",
      kind: "project",
    });
    await addThread("pj-ana", id, "m1");
    // The same item sits hidden within its minute, as after a Remove, while an
    // active row of it exists: bringing the hidden one back would collide.
    const active = await prisma.projectItem.findFirstOrThrow();
    const { id: _id, ...rest } = active;
    await prisma.projectItem.create({
      data: {
        ...rest,
        hiddenAt: new Date(),
        removeAt: new Date(Date.now() + 60_000),
        removedBy: active.personId,
      },
    });
    const again = await addThread("pj-ana", id, "m1");
    expect(again.added).toBe(0);
    expect(again.known).toBe(1);
    const results = await Promise.all([
      addThread("pj-ana", id, "m1"),
      addThread("pj-ana", id, "m1"),
    ]);
    expect(results.every((r) => r.added === 0)).toBe(true);
  });

  describe("a copy is only written by the worker that holds the row", () => {
    const MB = 1024 * 1024;

    it("a worker that lost its lease stops and leaves the new owner's copy alone", async () => {
      await indexFile("pj-ana", "slow");
      let stolen = false;
      world.files.set("slow", () => {
        let sent = 0;
        return new ReadableStream<Uint8Array>({
          async pull(controller) {
            if (sent === 3 && !stolen) {
              stolen = true;
              // Another worker takes the row and starts its own copy.
              await prisma.projectItem.updateMany({
                data: { leaseUntil: new Date(Date.now() + 600_000) },
              });
              await prisma.projectCopy.deleteMany();
              const row = await prisma.projectItem.findFirstOrThrow();
              await prisma.projectCopy.create({
                data: {
                  shareId: row.shareId as string,
                  kind: "file",
                  meta: {},
                  complete: false,
                },
              });
            }
            if (sent === 6) return controller.close();
            controller.enqueue(new Uint8Array(MB));
            sent++;
          },
        });
      });
      const { id } = await createProject("pj-ana", {
        name: "Harbor",
        kind: "project",
      });
      await addFile("pj-ana", id, "slow");
      await runProjectWorker({ budgetMs: 20_000 });
      const [row] = await prisma.projectItem.findMany();
      expect(row.state).toBe("shared");
      // The other worker's copy was not deleted by the one that lost.
      expect(await prisma.projectCopy.count()).toBe(1);
    });

    it("a stored row without a complete copy goes back to storing, never to ready", async () => {
      await indexMail("pj-ana", ["m1"]);
      const { id } = await createProject("pj-ana", {
        name: "Harbor",
        kind: "project",
      });
      await addThread("pj-ana", id, "m1");
      await finish();
      await prisma.projectCopy.deleteMany();
      await prisma.projectItem.updateMany({
        data: { state: "stored", nextTryAt: new Date(0), leaseUntil: null },
      });
      await runProjectWorker({ budgetMs: 20_000 });
      const [row] = await prisma.projectItem.findMany();
      const copy = await prisma.projectCopy.findFirst();
      expect(row.state === "ready").toBe(copy?.complete === true);
    });

    it("a file whose parts go while it is sent ends in an error, not in a short file", async () => {
      await indexFile("pj-ana", "f2");
      world.files.set("f2", Buffer.alloc(3 * MB, 7));
      const { id } = await createProject("pj-ana", {
        name: "Harbor",
        kind: "project",
      });
      await addFile("pj-ana", id, "f2");
      await finish();
      const [item] = (await readProject("pj-ana", id)).items;
      const answer = await readFileBytes("pj-ana", id, item.id);
      const reader = answer.stream.getReader();
      await reader.read();
      await prisma.projectCopyPart.deleteMany({ where: { seq: { gt: 0 } } });
      await expect(
        (async () => {
          for (;;) if ((await reader.read()).done) return;
        })(),
      ).rejects.toThrow();
    });

    it("an item still being added when its project is deleted leaves no title behind", async () => {
      await indexMail("pj-ana", ["m1"]);
      const { id } = await createProject("pj-ana", {
        name: "Harbor",
        kind: "project",
      });
      await addThread("pj-ana", id, "m1");
      await finish();
      await prisma.projectItem.updateMany({ data: { state: "stored" } });
      await deleteProject("pj-ana", id, new Date(Date.now() - 61_000));
      await finish();
      expect(await prisma.projectItem.count()).toBe(0);
      expect(await prisma.projectCopy.count()).toBe(0);
    });
    it("a worker that lost its lease and then fails does not touch the new owner's ready copy", async () => {
      await indexFile("pj-ana", "late");
      let stolen = false;
      world.files.set("late", () => {
        let sent = 0;
        return new ReadableStream<Uint8Array>({
          async pull(controller) {
            if (sent === 2 && !stolen) {
              stolen = true;
              // The other worker finishes the whole copy meanwhile.
              const row = await prisma.projectItem.findFirstOrThrow();
              await prisma.projectCopy.deleteMany();
              await prisma.projectCopy.create({
                data: {
                  shareId: row.shareId as string,
                  kind: "file",
                  meta: { name: "late.pdf", mime: "application/pdf", size: 1 },
                  complete: true,
                },
              });
              await prisma.projectItem.updateMany({
                data: {
                  state: "ready",
                  leaseUntil: new Date(Date.now() + 600_000),
                },
              });
              throw new Error("connection reset");
            }
            controller.enqueue(new Uint8Array(MB));
            sent++;
          },
        });
      });
      const { id } = await createProject("pj-ana", {
        name: "Harbor",
        kind: "project",
      });
      await addFile("pj-ana", id, "late");
      await runProjectWorker({ budgetMs: 20_000 });
      expect(
        await prisma.projectCopy.count({ where: { complete: true } }),
      ).toBe(1);
      const [row] = await prisma.projectItem.findMany();
      expect(row.state).toBe("ready");
      expect(engine.projects.copiesOf(id)).toHaveLength(1);
    });

    it("the same when the late error says the file is gone: the share is not withdrawn", async () => {
      await indexFile("pj-ana", "late2");
      const { DriveFileError } = await import("@/utils/mcp/drive-read");
      let stolen = false;
      world.files.set("late2", () => {
        let sent = 0;
        return new ReadableStream<Uint8Array>({
          async pull(controller) {
            if (sent === 2 && !stolen) {
              stolen = true;
              const row = await prisma.projectItem.findFirstOrThrow();
              await prisma.projectCopy.deleteMany();
              await prisma.projectCopy.create({
                data: {
                  shareId: row.shareId as string,
                  kind: "file",
                  meta: { name: "late.pdf", mime: "application/pdf", size: 1 },
                  complete: true,
                },
              });
              await prisma.projectItem.updateMany({
                data: {
                  state: "ready",
                  leaseUntil: new Date(Date.now() + 600_000),
                },
              });
              controller.error(new DriveFileError("not_found", "gone", 404));
              return;
            }
            controller.enqueue(new Uint8Array(MB));
            sent++;
          },
        });
      });
      const { id } = await createProject("pj-ana", {
        name: "Harbor",
        kind: "project",
      });
      await addFile("pj-ana", id, "late2");
      await runProjectWorker({ budgetMs: 20_000 });
      const [row] = await prisma.projectItem.findMany();
      expect(row.state).toBe("ready");
      expect(engine.projects.copiesOf(id)).toHaveLength(1);
    });

    it("an attachment the person took out stays out when the mail is stored again", async () => {
      ana.add({
        id: "att9",
        threadId: "t-att9",
        attachments: [{ name: "x.pdf" }],
      });
      await enqueueEngineItems({
        source: "gmail",
        sourceRowId: "pj-ana",
        items: [
          {
            item_id: "att9",
            kind: "email",
            version: 1,
            op: "upsert",
            title: "t",
          },
          {
            item_id: "att9/file/1",
            kind: "file",
            version: 1,
            op: "upsert",
            title: "x.pdf",
          },
        ],
      });
      await sendAll("pj-ana", "gmail");
      const { id } = await createProject("pj-ana", {
        name: "Harbor",
        kind: "project",
      });
      await addThread("pj-ana", id, "att9");
      await finish();
      const file = (await readProject("pj-ana", id)).items.find(
        (i) => i.kind === "file",
      )!;
      await removeItem("pj-ana", id, file.id, new Date(Date.now() - 61_000));
      await finish();
      // The mail is stored again (as after a stop before it was marked stored).
      await prisma.projectCopy.deleteMany({ where: { kind: "email" } });
      await prisma.projectItem.updateMany({
        where: { kind: "email" },
        data: { state: "shared", nextTryAt: new Date(0), leaseUntil: null },
      });
      await finish();
      const items = (await readProject("pj-ana", id)).items;
      expect(items.map((i) => i.kind)).toEqual(["email"]);
    });
    it("a removed share that cannot be judged yet is not confirmed, and no bytes of it stay", async () => {
      await indexMail("pj-ana", ["m1"]);
      const { id } = await createProject("pj-ana", {
        name: "Harbor",
        kind: "project",
      });
      await addThread("pj-ana", id, "m1");
      await finish();
      const [row] = await prisma.projectItem.findMany();
      await prisma.projectItem.updateMany({ data: { state: "shared" } });
      const share = engine.projects.shares.get(row.shareId as string)!;
      share.removed = true;
      engine.projects.queue.add(share.id);
      engine.forced.push({
        status: 503,
        code: "unavailable",
        match: (r) => r.method === "GET" && r.path.startsWith("/v1/subjects/"),
      });
      await runProjectWorker({ budgetMs: 20_000 });
      expect(engine.projects.queue.has(share.id)).toBe(true);
      engine.forced.length = 0;
      await finish();
      expect(engine.projects.queue.size).toBe(0);
      expect(await prisma.projectCopy.count()).toBe(0);
    });

    it("a mail added again while its old removal is still waiting comes with its attachments", async () => {
      ana.add({
        id: "att8",
        threadId: "t-att8",
        attachments: [{ name: "y.pdf" }],
      });
      await enqueueEngineItems({
        source: "gmail",
        sourceRowId: "pj-ana",
        items: [
          {
            item_id: "att8",
            kind: "email",
            version: 1,
            op: "upsert",
            title: "t",
          },
          {
            item_id: "att8/file/1",
            kind: "file",
            version: 1,
            op: "upsert",
            title: "y.pdf",
          },
        ],
      });
      await sendAll("pj-ana", "gmail");
      const { id } = await createProject("pj-ana", {
        name: "Harbor",
        kind: "project",
      });
      await addThread("pj-ana", id, "att8");
      await finish();
      const mail = (await readProject("pj-ana", id)).items.find(
        (i) => i.kind === "email",
      )!;
      await removeItem("pj-ana", id, mail.id, new Date(Date.now() - 61_000));
      // The engine does not take the removal yet: the hidden rows wait.
      engine.forced.push({
        status: 503,
        code: "unavailable",
        match: (r) => r.method === "DELETE" && r.path.startsWith("/v1/shares/"),
      });
      await runProjectWorker({ budgetMs: 20_000 });
      await addThread("pj-ana", id, "att8");
      engine.forced.length = 0;
      await finish();
      const items = (await readProject("pj-ana", id)).items;
      expect(items.map((i) => i.kind).sort()).toEqual(["email", "file"]);
    });

    it("a row that goes while its copy is written leaves no copy even when the download then fails", async () => {
      await indexFile("pj-ana", "orphan");
      let once = true;
      world.files.set("orphan", () => {
        let sent = 0;
        return new ReadableStream<Uint8Array>({
          async pull(controller) {
            if (sent === 2 && once) {
              once = false;
              await prisma.projectItem.deleteMany();
              throw new Error("connection reset");
            }
            controller.enqueue(new Uint8Array(MB));
            sent++;
          },
        });
      });
      const { id } = await createProject("pj-ana", {
        name: "Harbor",
        kind: "project",
      });
      await addFile("pj-ana", id, "orphan");
      await runProjectWorker({ budgetMs: 20_000 });
      expect(await prisma.projectCopy.count()).toBe(0);
      expect(await prisma.projectCopyPart.count()).toBe(0);
    });

    it("an item removed while its copy is written is not marked stored", async () => {
      await indexFile("pj-ana", "hid");
      let once = true;
      world.files.set("hid", () => {
        let sent = 0;
        return new ReadableStream<Uint8Array>({
          async pull(controller) {
            if (sent === 2 && once) {
              once = false;
              await prisma.projectItem.updateMany({
                data: {
                  hiddenAt: new Date(),
                  removeAt: new Date(Date.now() + 60_000),
                },
              });
            }
            if (sent === 4) return controller.close();
            controller.enqueue(new Uint8Array(MB));
            sent++;
          },
        });
      });
      const { id } = await createProject("pj-ana", {
        name: "Harbor",
        kind: "project",
      });
      await addFile("pj-ana", id, "hid");
      await runProjectWorker({ budgetMs: 20_000 });
      const [row] = await prisma.projectItem.findMany();
      expect(row.state).toBe("shared");
      expect(row.title).toBeNull();
    });
  });

  describe("large files", () => {
    const MB = 1024 * 1024;

    it("a 100 MB file is stored part by part and answered before the last part is read", async () => {
      await indexFile("pj-ana", "big");
      const seen = { storedAtLastPull: 0, pulls: 0 };
      world.files.set("big", () => {
        let sent = 0;
        return new ReadableStream<Uint8Array>({
          async pull(controller) {
            seen.pulls++;
            if (sent === 100) {
              seen.storedAtLastPull = await prisma.projectCopyPart.count({
                where: { kind: "file" },
              });
              return controller.close();
            }
            controller.enqueue(new Uint8Array(MB).fill(sent % 251));
            sent++;
          },
        });
      });
      const { id } = await createProject("pj-ana", {
        name: "Harbor",
        kind: "project",
      });
      await addFile("pj-ana", id, "big");
      await finish();
      // Each part was in the database before the source was asked for more.
      expect(seen.storedAtLastPull).toBeGreaterThanOrEqual(99);
      const [item] = (await readProject("pj-ana", id)).items;
      expect(item.state).toBe("ready");

      const find = vi.spyOn(prisma.projectCopyPart, "findFirst");
      const answer = await readFileBytes("pj-ana", id, item.id);
      expect(answer.size).toBe(100 * MB);
      const reader = answer.stream.getReader();
      const first = await reader.read();
      expect(first.value?.length).toBe(MB);
      expect(find.mock.calls.length).toBeLessThan(5);
      let total = first.value?.length ?? 0;
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value.length;
      }
      expect(total).toBe(100 * MB);
    });

    it("a stop in the middle of a file leaves no copy that counts as ready", async () => {
      await indexFile("pj-ana", "half");
      let calls = 0;
      world.files.set("half", () => {
        calls++;
        let sent = 0;
        return new ReadableStream<Uint8Array>({
          pull(controller) {
            if (sent === 3 && calls === 1) throw new Error("connection lost");
            if (sent === 5) return controller.close();
            controller.enqueue(new Uint8Array(MB));
            sent++;
          },
        });
      });
      const { id } = await createProject("pj-ana", {
        name: "Harbor",
        kind: "project",
      });
      await addFile("pj-ana", id, "half");
      await runProjectWorker({ budgetMs: 20_000 });
      const [stopped] = await prisma.projectItem.findMany();
      expect(stopped.state).toBe("shared");
      expect(await prisma.projectCopy.count()).toBe(0);
      expect(await prisma.projectCopyPart.count()).toBe(0);
      await finish();
      const [item] = (await readProject("pj-ana", id)).items;
      expect(item.state).toBe("ready");
      expect(await prisma.projectCopyPart.count()).toBe(5);
    });

    it("a file that turns out too large while it is read is dropped with its reason", async () => {
      await indexFile("pj-ana", "grows");
      world.files.set(
        "grows",
        () =>
          new ReadableStream<Uint8Array>({
            async pull(controller) {
              const { DriveFileError } = await import("@/utils/mcp/drive-read");
              controller.enqueue(new Uint8Array(MB));
              if (controller.desiredSize !== null)
                controller.error(new DriveFileError("too_large", "x", 413));
            },
          }),
      );
      const { id } = await createProject("pj-ana", {
        name: "Harbor",
        kind: "project",
      });
      await addFile("pj-ana", id, "grows");
      await finish();
      const [row] = await prisma.projectItem.findMany();
      expect(row.state).toBe("failed");
      expect(row.failReason).toBe("too_large");
      expect(await prisma.projectCopy.count()).toBe(0);
      expect(engine.projects.copiesOf(id)).toHaveLength(0);
    });
  });

  describe("a deletion never stays hidden for good", () => {
    it("owner deletes, then leaves the company within the minute: the deletion is finished first", async () => {
      await indexMail("pj-ana", ["m1"]);
      const { id } = await createProject("pj-ana", {
        name: "Harbor",
        kind: "project",
      });
      await addPerson("pj-ana", id, "pj-ben");
      await addThread("pj-ana", id, "m1");
      await finish();
      await deleteProject("pj-ana", id, new Date());
      await prisma.member.deleteMany({ where: { emailAccountId: "pj-ana" } });
      await sync();
      expect(engine.projects.subjects.size).toBe(0);
      expect(await prisma.projectHidden.count()).toBe(0);
    });

    it("owner is gone before the minute is over: the project is there again, to take over", async () => {
      const { id } = await createProject("pj-ana", {
        name: "Harbor",
        kind: "project",
      });
      await addPerson("pj-ana", id, "pj-ben");
      await deleteProject("pj-ana", id, new Date());
      const ana = await getProjectPerson("pj-ana");
      await prisma.enginePerson.update({
        where: { id: ana!.personId },
        data: { retiredAt: new Date() },
      });
      await prisma.projectHidden.updateMany({
        data: { removeAt: new Date(Date.now() - 1000) },
      });
      await finish();
      expect((await readProject("pj-ben", id)).name).toBe("Harbor");
      expect(await prisma.projectHidden.count()).toBe(0);
    });

    it("item removed by someone who then leaves: engine told first", async () => {
      await indexMail("pj-ana", ["m1"]);
      const { id } = await createProject("pj-ana", {
        name: "Harbor",
        kind: "project",
      });
      await addPerson("pj-ana", id, "pj-ben");
      await addThread("pj-ana", id, "m1");
      await finish();
      const [item] = (await readProject("pj-ana", id)).items;
      await removeItem("pj-ana", id, item.id, new Date());
      await prisma.member.deleteMany({ where: { emailAccountId: "pj-ana" } });
      await sync();
      expect(engine.projects.copiesOf(id)).toHaveLength(0);
    });

    it("item whose remover and adder are both gone: the item is there again", async () => {
      await indexMail("pj-ana", ["m1"]);
      const { id } = await createProject("pj-ana", {
        name: "Harbor",
        kind: "project",
      });
      await addPerson("pj-ana", id, "pj-ben");
      await addThread("pj-ana", id, "m1");
      await finish();
      const [item] = (await readProject("pj-ana", id)).items;
      await removeItem("pj-ana", id, item.id, new Date(Date.now() - 61_000));
      const ana = await getProjectPerson("pj-ana");
      await prisma.enginePerson.update({
        where: { id: ana!.personId },
        data: { retiredAt: new Date() },
      });
      await finish();
      const seen = await readProject("pj-ben", id);
      expect(seen.items.map((i) => i.state)).toEqual(["ready"]);
      expect(await prisma.projectCopy.count()).toBe(1);
    });

    it("when the engine cannot be reached, the leaving is held back until the deletion is done", async () => {
      await indexMail("pj-ana", ["m1"]);
      const { id } = await createProject("pj-ana", {
        name: "Harbor",
        kind: "project",
      });
      await addPerson("pj-ana", id, "pj-ben");
      await addThread("pj-ana", id, "m1");
      await finish();
      const [item] = (await readProject("pj-ana", id)).items;
      await removeItem("pj-ana", id, item.id, new Date());
      const ana = await getProjectPerson("pj-ana");
      engine.forced.push({
        status: 503,
        code: "unavailable",
        match: (r) => r.method === "DELETE" && r.path.startsWith("/v1/shares/"),
      });
      await prisma.member.deleteMany({ where: { emailAccountId: "pj-ana" } });
      await sync();
      expect(engine.projects.leftPeople.has(ana!.personId)).toBe(false);
      const held = await prisma.enginePerson.findUniqueOrThrow({
        where: { id: ana!.personId },
      });
      expect(held.retiredAt).toBeNull();
      engine.forced.length = 0;
      await sync();
      expect(engine.projects.copiesOf(id)).toHaveLength(0);
      expect(engine.projects.leftPeople.has(ana!.personId)).toBe(true);
      expect((await readProject("pj-ben", id)).items).toHaveLength(0);
    });

    it("more than a hundred hidden items of a leaver are all finished first", async () => {
      await indexMail("pj-ana", ["m1"]);
      const { id } = await createProject("pj-ana", {
        name: "Harbor",
        kind: "project",
      });
      await addThread("pj-ana", id, "m1");
      await finish();
      const ana = await getProjectPerson("pj-ana");
      const [mail] = await prisma.projectItem.findMany();
      await prisma.projectItem.createMany({
        data: Array.from({ length: 120 }, (_, i) => ({
          personId: ana!.personId,
          projectId: id,
          connectionId: mail.connectionId,
          itemId: `extra-${i}`,
          source: "gmail",
          kind: "email",
          hiddenAt: new Date(),
          removeAt: new Date(Date.now() + 60_000),
          removedBy: ana!.personId,
        })),
      });
      await expect(finishRemovalsOfLeaver(ana!.personId)).resolves.toBe(
        "finished",
      );
      expect(
        await prisma.projectItem.count({ where: { hiddenAt: { not: null } } }),
      ).toBe(0);
    });

    it("a deleted user's project deletion within the minute is finished before they are erased", async () => {
      const { id } = await createProject("pj-ana", {
        name: "Harbor",
        kind: "project",
      });
      await addPerson("pj-ana", id, "pj-ben");
      await deleteProject("pj-ana", id, new Date());
      await prisma.member.deleteMany({ where: { emailAccountId: "pj-ana" } });
      await prisma.emailAccount.deleteMany({ where: { id: "pj-ana" } });
      await prisma.user.delete({ where: { id: "pj-ana" } });
      await sync();
      expect(engine.projects.subjects.has(id)).toBe(false);
      expect(await prisma.projectHidden.count()).toBe(0);
    });

    it("lifting a hide where the item was added again meanwhile does not stop the worker", async () => {
      await indexMail("pj-ana", ["m1"]);
      const { id } = await createProject("pj-ana", {
        name: "Harbor",
        kind: "project",
      });
      await addThread("pj-ana", id, "m1");
      await finish();
      const [item] = await prisma.projectItem.findMany();
      await removeItem("pj-ana", id, item.id, new Date(Date.now() - 61_000));
      const { id: _id, shareId: _share, ...rest } = item;
      await prisma.projectItem.create({
        data: {
          ...rest,
          state: "waiting",
          hiddenAt: null,
          removeAt: null,
          removedBy: null,
        },
      });
      const ana = await getProjectPerson("pj-ana");
      await prisma.enginePerson.update({
        where: { id: ana!.personId },
        data: { retiredAt: new Date() },
      });
      await prisma.projectItem.updateMany({
        data: { nextTryAt: new Date(0), leaseUntil: null },
      });
      await expect(
        runProjectWorker({ budgetMs: 20_000 }),
      ).resolves.toMatchObject({ engine: "on" });
      expect(
        await prisma.projectItem.count({ where: { hiddenAt: { not: null } } }),
      ).toBe(0);
    });
  });

  it("no title, name or address in logs", async () => {
    ana.add({
      id: "secret",
      threadId: "t-secret",
      subject: "PLANTED-SUBJECT",
      from: "Planted Name <planted@example.invalid>",
    });
    const { id } = await createProject("pj-ana", {
      name: "PLANTED-PROJECT",
      kind: "project",
    });
    await addThread("pj-ana", id, "secret");
    await finish();
    const all = logged.join("\n");
    for (const word of [
      "PLANTED-SUBJECT",
      "Planted Name",
      "planted@example.invalid",
      "PLANTED-PROJECT",
    ])
      expect(all).not.toContain(word);
  });
});

async function drain(stream: ReadableStream<Uint8Array>) {
  const chunks: Buffer[] = [];
  const reader = stream.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(Buffer.from(value));
  }
  return Buffer.concat(chunks);
}

async function sync() {
  for (let i = 0; i < 3; i++) await runEngineSync(new Date());
}

async function merge(sourceUserId: string, targetUserId: string) {
  const account = await prisma.account.findFirstOrThrow({
    where: { userId: sourceUserId },
  });
  await mergeAccount({
    sourceAccountId: account.id,
    sourceUserId,
    targetUserId,
    email: `${sourceUserId}@example.invalid`,
    name: null,
    logger: createScopedLogger("test"),
  });
}

async function finish() {
  for (let i = 0; i < 6; i++) {
    await prisma.projectItem.updateMany({
      data: { nextTryAt: new Date(0), leaseUntil: null },
    });
    await runProjectWorker({ budgetMs: 20_000 });
  }
}

function addThread(userId: string, projectId: string, messageId: string) {
  return addItems(userId, projectId, {
    kind: "thread",
    emailAccountId: userId,
    id: `t-${messageId}`,
  });
}

async function addFile(userId: string, projectId: string, fileId: string) {
  const file = await prisma.storageFile.findFirstOrThrow({
    where: { fileId, emailAccountId: userId },
  });
  return addItems(userId, projectId, { kind: "file", storageFileId: file.id });
}

async function indexMail(userId: string, ids: string[]) {
  const box = world.boxes.get(userId) as FakeMailbox;
  for (const id of ids)
    box.add({ id, threadId: `t-${id}`, html: `<p>HTMLBODY ${id}</p>` });
  const items = ids.map((id) => ({
    item_id: id,
    kind: "email" as const,
    version: 1,
    op: "upsert" as const,
    title: `Made-up title ${id}`,
  }));
  await enqueueEngineItems({ source: "gmail", sourceRowId: userId, items });
  await sendAll(userId, "gmail");
}

async function indexFile(userId: string, fileId: string) {
  await prisma.storageSyncState.upsert({
    where: { connectionKey: `raven:${userId}` },
    create: {
      source: "raven_drive",
      connectionKey: `raven:${userId}`,
      emailAccountId: userId,
    },
    update: {},
  });
  await prisma.storageFile.create({
    data: {
      source: "raven_drive",
      connectionKey: `raven:${userId}`,
      fileId,
      name: `${fileId}.pdf`,
      emailAccountId: userId,
    },
  });
  await enqueueEngineItems({
    source: "raven_drive",
    sourceRowId: userId,
    items: [
      {
        item_id: fileId,
        kind: "file",
        version: 1,
        op: "upsert",
        title: `${fileId}.pdf`,
      },
    ],
  });
  await sendAll(userId, "raven_drive");
}

async function sendAll(userId: string, source: "gmail" | "raven_drive") {
  const link = await ensureEngineConnection({ source, sourceRowId: userId });
  await runLane(link!.connectionId, createRunClock(new Date()));
}

async function seedUser(id: string, orgId: string | null) {
  await prisma.user.create({
    data: { id, email: `${id}@example.invalid`, name: id },
  });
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
  if (!orgId) return;
  await prisma.organization.upsert({
    where: { id: orgId },
    create: { id: orgId, name: orgId, slug: orgId },
    update: {},
  });
  await prisma.member.create({
    data: { organizationId: orgId, emailAccountId: id },
  });
}

async function cleanup() {
  await prisma.projectItem.deleteMany();
  await prisma.projectCopy.deleteMany();
  await prisma.projectHidden.deleteMany();
  await prisma.engineOutbox.deleteMany();
  await prisma.engineConnection.deleteMany();
  await prisma.enginePerson.deleteMany();
  await prisma.storageFile.deleteMany({
    where: { emailAccountId: { startsWith: "pj-" } },
  });
  await prisma.storageSyncState.deleteMany({
    where: { emailAccountId: { startsWith: "pj-" } },
  });
  await prisma.member.deleteMany({
    where: { emailAccountId: { startsWith: "pj-" } },
  });
  await prisma.organization.deleteMany({
    where: { id: { in: ["org-one", "org-two"] } },
  });
  await prisma.user.deleteMany({ where: { id: { startsWith: "pj-" } } });
}

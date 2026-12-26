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
  STORAGE_DROPBOX_ENABLED: true as boolean,
  STORAGE_BOX_ENABLED: true as boolean,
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
import type { Prisma } from "@/generated/prisma/client";
import { FakeEngine } from "@/__tests__/helpers/engine-fake";
import { upsertDriveConnection } from "@/utils/drive/handle-drive-callback";
import { FILE_SOURCES } from "@/utils/engine/store-feeds/files";
import { registerEngineFeed, unregisterEngineFeed } from "@/utils/engine/feed";
import { mailFeed } from "@/utils/engine/mail/mail-feed";
import { createRunClock } from "@/utils/engine/run-clock";
import { runEngineSync } from "@/utils/engine/run";
import { searchEngine } from "@/utils/engine/search";
import { runStoreFeeds } from "@/utils/engine/store-feeds/run";
import "@/utils/engine/store-feeds/register";
import { upsertStorageConnection } from "@/utils/storage/handle-storage-callback";
import type { EngineItem } from "@/utils/engine/types";

const users = ["engine-feed-a", "engine-feed-b"];
const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
let engine: FakeEngine;
let accepted: EngineItem[];
let logged: string[];
let clock: Date;

vi.setConfig({ testTimeout: 120_000 });

describe.skipIf(!process.env.RUN_DB_TESTS)("Engine store feeds", () => {
  beforeEach(async () => {
    await cleanup();
    settings.ENGINE_URL = "http://engine.invalid";
    settings.ENGINE_SERVICE_KEY = "made-up-service-key";
    settings.ENGINE_CLAIM_KEY = "made-up-claim-key-of-32-characters!!";
    settings.STORAGE_DROPBOX_ENABLED = true;
    settings.STORAGE_BOX_ENABLED = true;
    engine = new FakeEngine();
    accepted = [];
    vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
      const response = await engine.fetch(url, init);
      if (url.endsWith("/v1/ingest") && response.ok) {
        const { repeated } = await response.clone().json();
        if (!repeated) accepted.push(...JSON.parse(String(init.body)).items);
      }
      return response;
    });
    logged = [];
    for (const level of ["log", "error", "warn", "info"] as const) {
      vi.spyOn(console, level).mockImplementation((...args) => {
        logged.push(args.join(" "));
      });
    }
    clock = new Date("2026-12-25T10:00:00Z");
    for (const id of users) await seedUser(id);
    for (const source of FILE_SOURCES) registerEngineFeed(source, mailFeed);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    for (const source of FILE_SOURCES) unregisterEngineFeed(source);
  });
  afterAll(cleanup);

  it("two people, one shared file: each finds only their own through searchEngine", async () => {
    await file("drive-a", "shared-id", "alpha shared plan");
    await file("drive-b", "shared-id", "beta shared plan");
    await step();

    const a = await searchEngine("engine-feed-a", { query: "shared" });
    const b = await searchEngine("engine-feed-b", { query: "shared" });
    expect(
      a.items.map((i) => [i.item_id, i.title]),
      logged.join("\n"),
    ).toEqual([["shared-id", "alpha shared plan"]]);
    expect(b.items.map((i) => [i.item_id, i.title])).toEqual([
      ["shared-id", "beta shared plan"],
    ]);
  });

  it("a deleted file goes; a file that comes back is found again", async () => {
    await file("drive-a", "returning", "returning report");
    await step();
    const first = await sentRow("drive-a", "returning");
    await prisma.storageFile.updateMany({
      where: { connectionKey: "drive-a", fileId: "returning" },
      data: { deletedAt: clock },
    });
    await step(MINUTE);
    expect(await engineIds("drive-a")).toEqual([]);

    await prisma.storageFile.updateMany({
      where: { connectionKey: "drive-a", fileId: "returning" },
      data: { deletedAt: null },
    });
    await step(MINUTE);
    expect(await engineIds("drive-a")).toEqual(["returning"]);
    expect(
      Number((await sentRow("drive-a", "returning")).version),
    ).toBeGreaterThan(Number(first.version));
  });

  it("a stop before the commit, a replay and two runs at once: 1,200 rows arrive exactly once", async () => {
    // One connection only: the stop must hit the connection that has the rows,
    // whatever order the feed picks them in.
    await prisma.driveConnection.delete({ where: { id: "drive-b" } });
    await files("drive-a", 1200);
    // The stop hits drive-a's commit only, whatever order the links run in.
    const realTransaction = prisma.$transaction.bind(prisma) as (
      ...args: unknown[]
    ) => Promise<unknown>;
    let stopped = false;
    const transaction = vi
      .spyOn(prisma, "$transaction")
      .mockImplementation((async (...args: unknown[]) => {
        const [work] = args;
        if (typeof work !== "function") return await realTransaction(...args);
        const driveA = await connection("drive-a");
        return await realTransaction(async (tx: typeof prisma) => {
          let lockedId: unknown;
          const seen = new Proxy(tx, {
            get(target, key, receiver) {
              const value = Reflect.get(target, key, receiver);
              if (key !== "$queryRaw") return value;
              return (strings: unknown, ...values: unknown[]) => {
                lockedId ??= values[0];
                return (value as (...a: unknown[]) => unknown).call(
                  target,
                  strings,
                  ...values,
                );
              };
            },
          });
          const result = await work(seen);
          if (!stopped && lockedId === driveA.id && result) {
            stopped = true;
            throw new Error("made-up stop");
          }
          return result;
        });
      }) as never);
    await runStoreFeeds(clock, frozenClock());
    transaction.mockRestore();
    expect(stopped).toBe(true);
    expect(await prisma.engineOutbox.count()).toBe(0);
    expect(await prisma.engineMailItem.count()).toBe(0);

    await Promise.all([
      runStoreFeeds(clock, frozenClock()),
      runStoreFeeds(clock, frozenClock()),
    ]);
    await runEngineSync(clock, frozenClock());
    expect(accepted).toHaveLength(1200);
    expect(new Set(accepted.map((i) => i.item_id)).size).toBe(1200);
    expect(await engineIds("drive-a")).toHaveLength(1200);
  });

  it("no title, name or address in a log line", async () => {
    await file("drive-a", "private", "Secret Title", {
      ownerEmail: "Secret.Name@Example.Invalid",
    });
    const transaction = vi
      .spyOn(prisma, "$transaction")
      .mockImplementationOnce(async () => {
        throw new Error("made-up failure");
      });
    await runStoreFeeds(clock, frozenClock());
    transaction.mockRestore();
    expect(logged.length).toBeGreaterThan(0);
    expect(logged.join("\n")).not.toMatch(
      /Secret Title|Secret\.Name|Example\.Invalid/i,
    );
  });

  it("no changes, nothing sent, also after a Raven Drive pass rewrote every row", async () => {
    await prisma.storageSyncState.create({
      data: {
        connectionKey: "raven:engine-feed-a",
        source: "raven_drive",
        emailAccountId: "engine-feed-a",
      },
    });
    await file("raven:engine-feed-a", "raven-1", "unchanged", {
      source: "raven_drive",
    });
    await step();
    const sent = accepted.length;
    await step();
    expect(accepted).toHaveLength(sent);

    await prisma.storageFile.updateMany({
      where: { connectionKey: "raven:engine-feed-a" },
      data: { lastSeenAt: new Date(clock.getTime() + DAY) },
    });
    await step();
    expect(accepted).toHaveLength(sent);
  });

  it("rename and move give one item with a higher version; one file through two mailboxes: unlinking one keeps the other", async () => {
    await file("drive-a", "same-file", "before", { folderPath: "/old" });
    await file("drive-b", "same-file", "other copy");
    await step();
    const before = await sentRow("drive-a", "same-file");
    await prisma.storageFile.updateMany({
      where: { connectionKey: "drive-a", fileId: "same-file" },
      data: { name: "after", folderPath: "/new" },
    });
    await step(MINUTE);
    const after = await sentRow("drive-a", "same-file");
    expect(Number(after.version)).toBeGreaterThan(Number(before.version));
    expect(
      accepted.filter((i) => i.item_id === "same-file" && i.title === "after"),
    ).toHaveLength(1);
    expect(engine.visibleItems((await connection("drive-a")).id)).toHaveLength(
      1,
    );

    await prisma.driveConnection.delete({ where: { id: "drive-a" } });
    await step();
    expect(await engineIds("drive-a", true)).toEqual([]);
    expect(
      (await searchEngine("engine-feed-b", { query: "other" })).items,
    ).toHaveLength(1);
  });

  it("an unlinked account is removed; another account over an old link starts empty (Google Drive, Dropbox); the same account keeps its rows", async () => {
    await file("drive-a", "old-google", "old google");
    await storageConnection("old-dropbox", "old-account");
    await file("storage:old-dropbox", "old-dropbox-file", "old dropbox", {
      source: "dropbox",
      storageConnectionId: "old-dropbox",
    });
    await step();
    const oldGoogle = await connection("drive-a");
    const oldDropbox = await connection("old-dropbox");

    await upsertDriveConnection({
      provider: "google",
      email: "different@example.invalid",
      emailAccountId: "engine-feed-a",
      accessToken: "made-up",
      refreshToken: "made-up",
      expiresAt: null,
    });
    expect(
      await prisma.storageFile.count({ where: { connectionKey: "drive-a" } }),
    ).toBe(0);
    expect(
      await prisma.storageSyncState.count({
        where: { driveConnectionId: "drive-a" },
      }),
    ).toBe(0);

    await upsertStorageConnection({
      provider: "dropbox",
      emailAccountId: "engine-feed-a",
      data: storageData("new@example.invalid", "new-account"),
    });
    expect(
      await prisma.storageConnection.findUnique({
        where: { id: "old-dropbox" },
      }),
    ).toBeNull();
    expect(
      await prisma.storageFile.count({
        where: { connectionKey: "storage:old-dropbox" },
      }),
    ).toBe(0);

    await step();
    expect(engine.connections.get(oldGoogle.id)?.hidden).toBe(true);
    expect(engine.connections.get(oldDropbox.id)?.hidden).toBe(true);
    const newGoogle = await connection("drive-a");
    expect(newGoogle.id).not.toBe(oldGoogle.id);
    expect(await engineIds("drive-a")).toEqual([]);

    await upsertDriveConnection({
      provider: "google",
      email: "DIFFERENT@example.invalid",
      emailAccountId: "engine-feed-a",
      accessToken: "made-up",
      refreshToken: "made-up",
      expiresAt: null,
    });
    const sameDropbox = await prisma.storageConnection.findFirstOrThrow({
      where: { providerAccountId: "new-account" },
    });
    await upsertStorageConnection({
      provider: "dropbox",
      emailAccountId: "engine-feed-a",
      data: storageData("same@example.invalid", "new-account"),
    });
    expect(
      await prisma.storageConnection.findUnique({
        where: { id: sameDropbox.id },
      }),
    ).not.toBeNull();
    expect((await connection("drive-a")).id).toBe(newGoogle.id);

    await prisma.driveConnection.delete({ where: { id: "drive-a" } });
    await step();
    expect(engine.connections.get(newGoogle.id)?.hidden).toBe(true);
  });

  it("an item missing in the engine is sent again by the daily list; a failing connection holds up no other; engine off makes no query", async () => {
    await file("drive-a", "missing", "missing file");
    await file("drive-b", "healthy", "healthy file");
    await step();
    const a = await connection("drive-a");
    engine.connections.get(a.id)!.items.delete("missing");
    await runEngineSync(new Date(clock.getTime() + DAY), frozenClock(DAY));
    await runStoreFeeds(new Date(clock.getTime() + DAY), frozenClock(DAY));
    await runEngineSync(new Date(clock.getTime() + DAY), frozenClock(DAY));
    expect(await engineIds("drive-a")).toContain("missing");

    const original = prisma.$queryRaw.bind(prisma);
    const raw = vi.spyOn(prisma, "$queryRaw");
    raw.mockImplementation((query, ...values) => {
      if (JSON.stringify([query, ...values]).includes(a.id))
        throw new Error("made-up stop");
      return original(query, ...values);
    });
    await file("drive-a", "blocked", "blocked file");
    await file("drive-b", "after-failure", "after failure");
    await runStoreFeeds(clock, frozenClock());
    raw.mockRestore();
    expect(await sentRow("drive-b", "after-failure")).toBeTruthy();
    expect(
      await prisma.engineMailItem.count({ where: { messageId: "blocked" } }),
    ).toBe(0);

    settings.ENGINE_CLAIM_KEY = undefined;
    const offQuery = vi.spyOn(prisma, "$queryRaw");
    expect(await runStoreFeeds(clock)).toEqual({ engine: "off" });
    expect(offQuery).not.toHaveBeenCalled();
  });

  it("Dropbox and Box: switch off sends nothing, on sends", async () => {
    await storageConnection("dropbox-link", "dropbox-account");
    await prisma.storageConnection.create({
      data: {
        id: "box-link",
        provider: "box",
        email: "box@example.invalid",
        providerAccountId: "box-account",
        emailAccountId: "engine-feed-a",
      },
    });
    await file("storage:dropbox-link", "dropbox-file", "dropbox title", {
      source: "dropbox",
      storageConnectionId: "dropbox-link",
    });
    await file("storage:box-link", "box-file", "box title", {
      source: "box",
      storageConnectionId: "box-link",
    });

    settings.STORAGE_DROPBOX_ENABLED = false;
    settings.STORAGE_BOX_ENABLED = false;
    await step();
    expect(
      await prisma.engineMailItem.count({
        where: { messageId: { in: ["dropbox-file", "box-file"] } },
      }),
    ).toBe(0);

    settings.STORAGE_DROPBOX_ENABLED = true;
    settings.STORAGE_BOX_ENABLED = true;
    await step(MINUTE);
    expect(await sentRow("dropbox-link", "dropbox-file")).toBeTruthy();
    expect(await sentRow("box-link", "box-file")).toBeTruthy();
  });

  it("maps Google Drive, OneDrive, Raven Drive, Dropbox and Box with only contract file metadata", async () => {
    await prisma.driveConnection.create({
      data: {
        id: "one-drive",
        provider: "microsoft",
        email: "one@example.invalid",
        emailAccountId: "engine-feed-a",
      },
    });
    await storageConnection("dropbox-link", "dropbox-account");
    await prisma.storageConnection.create({
      data: {
        id: "box-link",
        provider: "box",
        email: "box@example.invalid",
        providerAccountId: "box-account",
        emailAccountId: "engine-feed-a",
      },
    });
    await prisma.storageSyncState.create({
      data: {
        connectionKey: "raven:engine-feed-a",
        source: "raven_drive",
        emailAccountId: "engine-feed-a",
      },
    });
    for (const [key, id, source, storageConnectionId] of [
      ["drive-a", "google-file", "google", null],
      ["one-drive", "one-file", "microsoft", null],
      ["raven:engine-feed-a", "raven-file", "raven_drive", null],
      ["storage:dropbox-link", "dropbox-file", "dropbox", "dropbox-link"],
      ["storage:box-link", "box-file", "box", "box-link"],
    ] as const) {
      await file(key, id, `title-${id}`, {
        source,
        storageConnectionId,
        ownerEmail: "OWNER@Example.Invalid",
        webUrl: "https://files.invalid/secret",
        checksum: "not-sent",
        shared: true,
      });
    }
    await step();
    const items = accepted.filter((i) => i.item_id.endsWith("-file"));
    expect(items).toHaveLength(5);
    for (const item of items) {
      expect(item).toMatchObject({
        kind: "file",
        op: "upsert",
        mime: "application/pdf",
        size: 123,
        container: { folder: "/made-up" },
        people: [{ address: "owner@example.invalid", role: "owner" }],
      });
      expect(item).not.toHaveProperty("url");
      expect(JSON.stringify(item)).not.toMatch(/secret|not-sent|shared/);
    }
  });

  it("20 waiting batches hold a connection without holding up another", async () => {
    await file("drive-a", "waiting", "waiting");
    await file("drive-b", "goes", "goes");
    await runStoreFeeds(clock, frozenClock());
    const a = await connection("drive-a");
    await prisma.engineOutbox.createMany({
      data: Array.from({ length: 20 }, () => ({
        personId: a.personId,
        connectionId: a.id,
        kind: "batch",
        body: { items: [] },
        batchId: crypto.randomUUID(),
        nextTryAt: new Date(clock.getTime() + DAY),
      })),
    });
    await file("drive-a", "held", "held");
    await runStoreFeeds(clock, frozenClock());
    expect(
      await prisma.engineMailItem.count({ where: { messageId: "held" } }),
    ).toBe(0);
    expect(await sentRow("drive-b", "goes")).toBeTruthy();
  });
});

function frozenClock(afterMs = 0) {
  return createRunClock(new Date(clock.getTime() + afterMs), () => 0, 60_000);
}

async function step(afterMs = 0) {
  clock = new Date(clock.getTime() + afterMs);
  await runStoreFeeds(clock, frozenClock());
  await runEngineSync(clock, frozenClock());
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
  await prisma.driveConnection.create({
    data: {
      id: id.endsWith("-a") ? "drive-a" : "drive-b",
      provider: "google",
      email: `${id}@example.invalid`,
      emailAccountId: id,
    },
  });
  await prisma.storageSyncState.create({
    data: {
      connectionKey: id.endsWith("-a") ? "drive-a" : "drive-b",
      source: "google",
      driveConnectionId: id.endsWith("-a") ? "drive-a" : "drive-b",
      emailAccountId: id,
    },
  });
}

async function file(
  connectionKey: string,
  fileId: string,
  name: string,
  extra: Partial<Prisma.StorageFileUncheckedCreateInput> = {},
) {
  const drive = connectionKey.startsWith("drive-")
    ? connectionKey
    : connectionKey === "one-drive"
      ? "one-drive"
      : null;
  return await prisma.storageFile.create({
    data: {
      connectionKey,
      fileId,
      name,
      source: "google",
      emailAccountId:
        connectionKey === "drive-b" ? "engine-feed-b" : "engine-feed-a",
      driveConnectionId: drive,
      mimeType: "application/pdf",
      sizeBytes: 123,
      folderPath: "/made-up",
      providerCreatedAt: new Date("2026-12-01T00:00:00Z"),
      providerModifiedAt: new Date("2026-12-02T00:00:00Z"),
      ...extra,
    },
  });
}

function files(connectionKey: string, count: number) {
  return prisma.storageFile.createMany({
    data: Array.from({ length: count }, (_, i) => ({
      connectionKey,
      fileId: `bulk-${String(i).padStart(4, "0")}`,
      name: `bulk ${i}`,
      source: "google",
      emailAccountId: "engine-feed-a",
      driveConnectionId: connectionKey,
      providerCreatedAt: new Date("2026-12-01T00:00:00Z"),
      providerModifiedAt: new Date("2026-12-02T00:00:00Z"),
    })),
  });
}

function storageData(email: string, providerAccountId: string) {
  return {
    email,
    providerAccountId,
    accessToken: "made-up",
    refreshToken: "made-up",
    expiresAt: null,
    isConnected: true,
  };
}

async function storageConnection(id: string, accountId: string) {
  return await prisma.storageConnection.create({
    data: {
      id,
      provider: "dropbox",
      email: `${id}@example.invalid`,
      providerAccountId: accountId,
      emailAccountId: "engine-feed-a",
    },
  });
}

async function connection(sourceRowId: string) {
  return await prisma.engineConnection.findFirstOrThrow({
    where: { sourceRowId, retiredAt: null },
  });
}

async function sentRow(sourceRowId: string, messageId: string) {
  const linked = await connection(sourceRowId);
  return await prisma.engineMailItem.findUniqueOrThrow({
    where: {
      connectionId_messageId: { connectionId: linked.id, messageId },
    },
  });
}

async function engineIds(sourceRowId: string, includeRetired = false) {
  const rows = await prisma.engineConnection.findMany({
    where: { sourceRowId, ...(includeRetired ? {} : { retiredAt: null }) },
  });
  return rows
    .flatMap((c) => engine.visibleItems(c.id))
    .map((i) => i.item_id)
    .sort();
}

async function cleanup() {
  await prisma.engineOutbox.deleteMany();
  await prisma.engineConnection.deleteMany();
  await prisma.enginePerson.deleteMany();
  await prisma.chatReadConnection.deleteMany();
  await prisma.user.deleteMany({ where: { id: { in: users } } });
}

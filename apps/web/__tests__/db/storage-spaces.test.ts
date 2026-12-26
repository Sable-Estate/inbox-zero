import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";

const hoisted = vi.hoisted(() => ({
  ENGINE_URL: "http://engine.invalid" as string | undefined,
  ENGINE_SERVICE_KEY: "made-up-service-key" as string | undefined,
  ENGINE_CLAIM_KEY: "made-up-claim-key-of-32-characters!!" as
    | string
    | undefined,
  CRON_SECRET: "cron-secret" as string | undefined,
  signedIn: { userId: "sp-a" },
  raven: {
    items: new Map<
      string,
      { file_id: string; name: string; type?: string }[]
    >(),
    calls: [] as { path: string; driveId: string; fileId?: string }[],
  },
}));
vi.mock("@/env", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/env")>();
  const env = new Proxy(original.env, {
    get: (target, key) =>
      key in hoisted
        ? hoisted[key as keyof typeof hoisted]
        : Reflect.get(target, key),
  });
  return { ...original, env };
});
vi.mock("@/utils/mcp/pds", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/utils/mcp/pds")>();
  return {
    ...original,
    getPdsConfig: () => ({
      domainId: "made-up",
      accessKeyId: "made-up-key",
      accessKeySecret: "made-up-secret",
      parentFileId: "root",
      endpoint: "https://pds.invalid",
      shareBaseUrl: "https://share.invalid/s/",
    }),
    pdsCall: async (
      _config: unknown,
      path: string,
      body: { drive_id: string; parent_file_id?: string; file_id?: string },
    ) => {
      hoisted.raven.calls.push({
        path,
        driveId: body.drive_id,
        fileId: body.file_id,
      });
      if (path === "/v2/file/list")
        return {
          items:
            hoisted.raven.items.get(
              `${body.drive_id}:${body.parent_file_id}`,
            ) ?? [],
        };
      if (path === "/v2/file/get_download_url")
        return {
          url: `https://download.invalid/${body.drive_id}/${body.file_id}`,
        };
      throw new Error(`unexpected ${path}`);
    },
  };
});
vi.mock("@/utils/drive/provider", () => ({
  createDriveProviderWithRefresh: async (connection: {
    emailAccountId: string;
  }) => ({
    getAccessToken: () => `tok-${connection.emailAccountId}`,
  }),
}));
vi.mock("@/utils/mcp/drive-provisioning", () => ({
  provisionMissingDrives: vi.fn(async () => ({
    attempted: 0,
    ready: 0,
    failed: 0,
  })),
}));
vi.mock("@/utils/middleware", async () => {
  const { createWithErrorTestMiddleware } = await vi.importActual<
    typeof import("@/__tests__/helpers")
  >("@/__tests__/helpers");
  const { createScopedLogger } =
    await vi.importActual<typeof import("@/utils/logger")>("@/utils/logger");
  return {
    ...createWithErrorTestMiddleware(),
    withAuth:
      (_scope: string, handler: (req: unknown) => Promise<Response>) =>
      async (request: Record<string, unknown>) => {
        request.auth = { userId: hoisted.signedIn.userId };
        request.logger = createScopedLogger("storage-spaces-test");
        return handler(request);
      },
  };
});

import prisma from "@/utils/prisma";
import type { Prisma } from "@/generated/prisma/client";
import { createScopedLogger } from "@/utils/logger";
import { FakeEngine } from "@/__tests__/helpers/engine-fake";
import { FakeGoogleDrive } from "@/__tests__/helpers/fake-google-drive";
import { FILE_SOURCES } from "@/utils/engine/store-feeds/files";
import { registerEngineFeed, unregisterEngineFeed } from "@/utils/engine/feed";
import { gmailMailFeed } from "@/utils/engine/mail/mail-feed";
import { createRunClock } from "@/utils/engine/run-clock";
import { runEngineSync } from "@/utils/engine/run";
import { searchEngine } from "@/utils/engine/search";
import { runStoreFeeds } from "@/utils/engine/store-feeds/run";
import "@/utils/engine/store-feeds/register";
import { syncStorageForEmailAccount } from "@/utils/storage-ledger/run";
import {
  removeGoogleSpace,
  syncGoogleConnection,
} from "@/utils/storage-ledger/google-spaces";
import { runGoogleSource } from "@/utils/storage-ledger/google-source";
import { syncStorageConnection } from "@/utils/storage-ledger/sync";
import {
  dedupeStorageFiles,
  searchStorageFiles,
  storageFilesToCsv,
  storageSearchSchema,
} from "@/utils/storage-ledger/search";
import { searchStorageFilesForMcp } from "@/utils/mcp/storage-search";
import { GET as openFile } from "@/app/api/user/storage/open/route";
import { GET as runCron } from "@/app/api/cron/storage-sync/route";
import { appendUniqueFiles } from "@/app/(app)/[emailAccountId]/storage/file-list";

const logger = createScopedLogger("storage-spaces-test");
const people = ["sp-a", "sp-a2", "sp-b"] as const;
const HOUR = 60 * 60_000;
let google: FakeGoogleDrive;
let engine: FakeEngine;
let logged: string[];
let clock: Date;

vi.setConfig({ testTimeout: 120_000 });

describe.skipIf(!process.env.RUN_DB_TESTS)("Storage spaces", () => {
  beforeEach(async () => {
    await cleanup();
    hoisted.ENGINE_URL = "http://engine.invalid";
    hoisted.signedIn.userId = "sp-a";
    hoisted.raven.items.clear();
    hoisted.raven.calls.length = 0;
    google = new FakeGoogleDrive();
    engine = new FakeEngine();
    logged = [];
    clock = new Date("2026-12-25T10:00:00Z");
    vi.stubGlobal("fetch", async (url: string, init: RequestInit) =>
      String(url).includes("googleapis.com")
        ? google.fetch(url, init)
        : engine.fetch(url, init),
    );
    for (const level of ["log", "error", "warn", "info"] as const) {
      vi.spyOn(console, level).mockImplementation((...args) => {
        logged.push(args.join(" "));
      });
    }
    for (const source of FILE_SOURCES)
      registerEngineFeed(source, gmailMailFeed);
    await seed();
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    for (const source of FILE_SOURCES) unregisterEngineFeed(source);
  });
  afterAll(cleanup);

  it("two people, one on the team: only that person finds the file in list, search, CSV, AI tool and searchEngine", async () => {
    ravenFile("team-1", "f1", "Quarterly plan.pdf");
    await sync("sp-a");
    await sync("sp-b");
    // A stale row of the person who is not on the team proves the rule, not the pass.
    await prisma.storageFile.create({
      data: ravenRow("sp-b", "team-1", "f1", "Quarterly plan.pdf"),
    });
    await prisma.storageSyncState.upsert({
      where: { connectionKey: "raven:sp-b:team-1" },
      create: {
        connectionKey: "raven:sp-b:team-1",
        source: "raven_drive",
        emailAccountId: "sp-b",
        spaceId: "team-1",
      },
      update: {},
    });
    await step();

    for (const [userId, expected] of [
      ["sp-a", 1],
      ["sp-b", 0],
    ] as const) {
      const result = await list(userId);
      expect(result.files).toHaveLength(expected);
      expect(result.sources.includes("raven_drive")).toBe(expected === 1);
      expect(storageFilesToCsv(result.files).trim().split("\n")).toHaveLength(
        expected + 1,
      );
      const tool = await searchStorageFilesForMcp({ userId, logger });
      expect(tool.files).toHaveLength(expected);
      const found = await searchEngine(userId, { query: "Quarterly" });
      expect(found.items.filter((i) => i.kind === "file")).toHaveLength(
        expected,
      );
    }
  });

  it("taken off the team: gone from all of them before any pass, also when a pass writes afterwards; then deleted in the engine", async () => {
    ravenFile("team-1", "f1", "Quarterly plan.pdf");
    await sync("sp-a");
    await step();
    expect(
      (await searchEngine("sp-a", { query: "Quarterly" })).items,
    ).toHaveLength(1);

    await prisma.orgTeamMember.deleteMany({ where: { teamId: "team-1" } });
    expect((await list("sp-a")).files).toHaveLength(0);
    expect(
      (await searchEngine("sp-a", { query: "Quarterly" })).items,
    ).toHaveLength(0);
    expect(
      (await searchEngine("sp-a", { query: "Quarterly" })).groups,
    ).toBeNull();

    // A pass that was already running writes after the membership went.
    await syncStorageConnection({
      target: {
        source: "raven_drive",
        emailAccountId: "sp-a",
        driveConnectionId: null,
        spaceId: "team-1",
        spaceName: "Team One",
      },
      run: async (_cursor, onPage) => {
        await onPage({
          upserts: [
            {
              fileId: "f2",
              name: "Late write.pdf",
              shared: false,
              folderPath: "/",
            },
          ],
          deletedIds: [],
        });
        return { cursor: null, full: true };
      },
      logger,
    });
    expect(await prisma.storageFile.count({ where: { fileId: "f2" } })).toBe(1);
    expect((await list("sp-a")).files).toHaveLength(0);
    await step(HOUR);
    expect(await engineFileIds("sp-a")).toEqual([]);

    await sync("sp-a");
    expect(
      await prisma.storageFile.count({ where: { spaceId: "team-1" } }),
    ).toBe(0);
    expect(
      await prisma.storageSyncState.count({ where: { spaceId: "team-1" } }),
    ).toBe(0);
    await step(2 * HOUR);
    expect(await engineFileIds("sp-a")).toEqual([]);
  });

  it("two people in one Shared Drive: one is removed and loses its files in the next pass; the other keeps them", async () => {
    google.addDrive("drive-1", "Made-up drive", "sp-a", "sp-b");
    google.put({ id: "g1", name: "shared.pdf", driveId: "drive-1" });
    await syncGoogle("sp-a");
    await syncGoogle("sp-b");
    expect(await spaceFiles("sp-a", "drive-1")).toEqual(["g1"]);
    expect(await spaceFiles("sp-b", "drive-1")).toEqual(["g1"]);

    google.leave("drive-1", "sp-b");
    await syncGoogle("sp-b");
    expect(await spaceFiles("sp-b", "drive-1")).toEqual([]);
    expect(
      await prisma.storageSyncState.count({
        where: { emailAccountId: "sp-b", spaceId: "drive-1" },
      }),
    ).toBe(0);
    expect(await spaceFiles("sp-a", "drive-1")).toEqual(["g1"]);
  });

  it("a Shared Drive file never opened appears; new, changed and deleted files follow that drive's change list", async () => {
    google.addDrive("drive-1", "Made-up drive", "sp-a");
    google.put({ id: "never-opened", name: "never.pdf", driveId: "drive-1" });
    google.put({ id: "old", name: "old.pdf", driveId: "drive-1" });
    await syncGoogle("sp-a");
    const rows = await prisma.storageFile.findMany({
      where: { emailAccountId: "sp-a" },
    });
    expect(
      rows.map((r) => [r.fileId, r.spaceId, r.spaceName, r.folderPath]).sort(),
    ).toEqual([
      ["never-opened", "drive-1", "Made-up drive", "/"],
      ["old", "drive-1", "Made-up drive", "/"],
    ]);

    google.calls.length = 0;
    google.put({ id: "new", name: "new.pdf", driveId: "drive-1" });
    google.put({ id: "old", name: "renamed.pdf", driveId: "drive-1" });
    google.remove("never-opened");
    await syncGoogle("sp-a");
    expect(await spaceFiles("sp-a", "drive-1")).toEqual(["new", "old"]);
    const old = await prisma.storageFile.findFirstOrThrow({
      where: { fileId: "old", emailAccountId: "sp-a" },
    });
    expect(old.name).toBe("renamed.pdf");
    expect(
      google.calls.filter(
        (url) =>
          url.pathname.endsWith("/changes") &&
          url.searchParams.get("driveId") === "drive-1",
      ),
    ).toHaveLength(1);
  });

  it("rate limit, 403 rate limit, 500 and an unfinished drive list remove nothing", async () => {
    google.addDrive("drive-1", "Made-up drive", "sp-a");
    google.put({ id: "g1", name: "kept.pdf", driveId: "drive-1" });
    await syncGoogle("sp-a");
    const reason = (name: string) => () =>
      new Response(JSON.stringify({ error: { errors: [{ reason: name }] } }), {
        status: 403,
        headers: { "retry-after": "0.001" },
      });
    // Every answer fails while the person has in truth left the drive: with no
    // answer to read, nothing may be removed.
    google.leave("drive-1", "sp-a");
    const failures: [string, () => Response][] = [
      [
        "429",
        () =>
          new Response("{}", {
            status: 429,
            headers: { "retry-after": "0.001" },
          }),
      ],
      ["403 rate limit", reason("userRateLimitExceeded")],
      ["403 daily limit", reason("dailyLimitExceeded")],
      ["500", () => new Response("{}", { status: 500 })],
    ];
    for (const [, respond] of failures) {
      google.failNext(() => true, respond, 100);
      await syncGoogle("sp-a");
      google.clearFailures();
      expect(await spaceFiles("sp-a", "drive-1")).toEqual(["g1"]);
      expect(
        await prisma.storageSyncState.count({ where: { spaceId: "drive-1" } }),
      ).toBe(1);
    }

    // A list whose first page came and whose next page fails is never complete.
    google.join("drive-1", "sp-a");
    google.driveListBreaksAt = 500;
    await syncGoogle("sp-a");
    google.driveListBreaksAt = null;
    expect(await spaceFiles("sp-a", "drive-1")).toEqual(["g1"]);
    expect(
      await prisma.storageSyncState.count({ where: { spaceId: "drive-1" } }),
    ).toBe(1);
  });

  it("a List all files link, refused by drives.list, still gets its Shared Drives; a limited link gives no error", async () => {
    google.mode = "limited";
    google.addDrive("drive-1", "Made-up drive", "sp-a");
    google.put({ id: "g1", name: "found.pdf", driveId: "drive-1" });
    google.put({ id: "g2", name: "also.pdf", driveId: "drive-1" });
    const first = await syncGoogle("sp-a");
    expect(first.map((o) => o.outcome.status)).not.toContain("error");
    expect(await spaceFiles("sp-a", "drive-1")).toEqual(["g1", "g2"]);
    const row = await prisma.storageFile.findFirstOrThrow({
      where: { fileId: "g1", emailAccountId: "sp-a" },
    });
    expect(row.spaceName).toBeNull();

    // A drive joined later is found from the change log's drive entry.
    google.addDrive("drive-2", "Second drive", "sp-b");
    google.put({ id: "g3", name: "later.pdf", driveId: "drive-2" });
    google.join("drive-2", "sp-a");
    await syncGoogle("sp-a");
    expect(await spaceFiles("sp-a", "drive-2")).toEqual(["g3"]);

    // A drive.file link sees nothing and gets no error.
    google.mode = "limited";
    const limited = await syncGoogle("sp-b");
    expect(limited.map((o) => o.outcome.status)).not.toContain("error");
  });

  it.each([
    ["own pass first", ["own", "drive"], false],
    ["drive pass first", ["drive", "own"], false],
    ["own pass first, full listing", ["own", "drive"], true],
    ["drive pass first, full listing", ["drive", "own"], true],
  ] as const)("a file moved between My Drive and a Shared Drive is one live row, whichever pass runs first (%s)", async (_label, order, fullOwn) => {
    google.addDrive("drive-1", "Made-up drive", "sp-a");
    google.put({ id: "mv", name: "moving.pdf", owner: "sp-a" });
    await syncGoogle("sp-a");
    expect(await liveRows("mv")).toEqual([null]);

    for (const destination of ["drive-1", undefined]) {
      google.put({
        id: "mv",
        name: "moving.pdf",
        owner: "sp-a",
        driveId: destination,
      });
      if (fullOwn)
        await prisma.storageSyncState.updateMany({
          where: { connectionKey: "sp-conn-a" },
          data: { cursor: null },
        });
      for (const pass of order) await passOf(pass, "sp-a", "drive-1");
      expect(await liveRows("mv")).toEqual([destination ?? null]);
    }
  });

  it("a single file shared from a drive the person isn't in stays, also after the person leaves that drive", async () => {
    google.addDrive("drive-1", "Made-up drive", "sp-b", "sp-a");
    google.addDrive("drive-2", "Other drive", "sp-b");
    google.put({
      id: "s-in",
      name: "single.pdf",
      driveId: "drive-1",
      viewers: new Set(["sp-a"]),
    });
    google.put({
      id: "s-out",
      name: "outside.pdf",
      driveId: "drive-2",
      viewers: new Set(["sp-a"]),
    });
    await syncGoogle("sp-a");
    expect(await liveRows("s-out")).toEqual([null]);
    expect(await liveRows("s-in")).toEqual(["drive-1"]);

    google.leave("drive-1", "sp-a");
    await syncGoogle("sp-a");
    expect(await liveRows("s-in")).toEqual([null]);
    expect(await liveRows("s-out")).toEqual([null]);
  });

  it("a full pass of one space leaves the others' rows; a failing space holds up no other", async () => {
    google.addDrive("drive-1", "First", "sp-a");
    google.addDrive("drive-2", "Second", "sp-a");
    google.put({ id: "a1", name: "a1.pdf", driveId: "drive-1" });
    google.put({ id: "b1", name: "b1.pdf", driveId: "drive-2" });
    await syncGoogle("sp-a");

    google.put({ id: "b2", name: "b2.pdf", driveId: "drive-2" });
    google.failNext(
      (url) =>
        url.pathname.endsWith("/changes") &&
        url.searchParams.get("driveId") === "drive-1",
      () => new Response("{}", { status: 500 }),
      5,
    );
    const outcomes = await syncGoogle("sp-a");
    expect(outcomes.map((o) => o.outcome.status)).toContain("error");
    expect(await spaceFiles("sp-a", "drive-2")).toEqual(["b1", "b2"]);
    expect(await spaceFiles("sp-a", "drive-1")).toEqual(["a1"]);
    const failed = await prisma.storageSyncState.findUniqueOrThrow({
      where: { connectionKey: "sp-conn-a:drive-1" },
    });
    expect(failed.lastError).not.toBeNull();

    await prisma.storageSyncState.updateMany({
      where: { connectionKey: "sp-conn-a:drive-1" },
      data: { cursor: null },
    });
    google.remove("a1");
    await syncGoogle("sp-a");
    expect(await spaceFiles("sp-a", "drive-1")).toEqual([]);
    expect(await spaceFiles("sp-a", "drive-2")).toEqual(["b1", "b2"]);
  });

  it("two mailboxes, one file: one row shown; one loses access, the row stays", async () => {
    await prisma.orgTeamMember.create({
      data: { teamId: "team-1", memberId: "member-sp-a2" },
    });
    ravenFile("team-1", "f1", "Quarterly plan.pdf");
    await sync("sp-a");
    await sync("sp-a2");
    expect(await prisma.storageFile.count({ where: { fileId: "f1" } })).toBe(2);

    const result = await list("sp-a");
    expect(result.files).toHaveLength(2);
    expect(dedupeStorageFiles(result.files)).toHaveLength(1);
    expect(storageFilesToCsv(result.files).trim().split("\n")).toHaveLength(2);
    expect(
      appendUniqueFiles(
        result.files.slice(0, 1) as never,
        result.files as never,
      ),
    ).toHaveLength(1);
    expect(
      (await searchStorageFilesForMcp({ userId: "sp-a", logger })).files,
    ).toHaveLength(1);

    await prisma.orgTeamMember.deleteMany({
      where: { memberId: "member-sp-a2" },
    });
    const after = await list("sp-a");
    expect(after.files.map((f) => f.emailAccountId)).toEqual(["sp-a"]);
  });

  it("same folder path in two spaces: only the chosen space's files", async () => {
    await prisma.orgTeam.create({
      data: {
        id: "team-2",
        organizationId: "sp-org",
        name: "Team Two",
        slug: "team-two",
        pdsDriveId: "team-2",
        quotaBytes: 1,
        spaceStatus: "READY",
      },
    });
    await prisma.orgTeamMember.create({
      data: { teamId: "team-2", memberId: "member-sp-a" },
    });
    ravenFile("team-1", "one", "from-one.pdf", "/Shared");
    ravenFile("team-2", "two", "from-two.pdf", "/Shared");
    await sync("sp-a");
    const both = await list("sp-a", { folder: "/Shared" });
    expect(both.files.map((f) => f.name).sort()).toEqual([
      "from-one.pdf",
      "from-two.pdf",
    ]);
    const chosen = await list("sp-a", { folder: "/Shared", space: "team-2" });
    expect(chosen.files.map((f) => f.name)).toEqual(["from-two.pdf"]);
    expect(chosen.files[0].spaceName).toBe("Team Two team space");
  });

  it("opening a team file asks that team's space; another person or a former member gets nothing", async () => {
    ravenFile("team-1", "f1", "Quarterly plan.pdf");
    await sync("sp-a");
    const row = await prisma.storageFile.findFirstOrThrow({
      where: { fileId: "f1" },
    });
    const open = async (userId: string) => {
      hoisted.signedIn.userId = userId;
      return openFile(
        new Request(
          `http://localhost/api/user/storage/open?id=${row.id}`,
        ) as never,
        { params: Promise.resolve({}) },
      );
    };

    const response = await open("sp-a");
    expect(response.status).toBe(302);
    expect(response.headers.get("location")).toBe(
      "https://download.invalid/team-1/f1",
    );
    expect(
      hoisted.raven.calls.filter((c) => c.path === "/v2/file/get_download_url"),
    ).toEqual([
      { path: "/v2/file/get_download_url", driveId: "team-1", fileId: "f1" },
    ]);

    hoisted.raven.calls.length = 0;
    expect((await open("sp-b")).status).toBe(404);
    await prisma.orgTeamMember.deleteMany({ where: { teamId: "team-1" } });
    expect((await open("sp-a")).status).toBe(404);
    expect(hoisted.raven.calls).toEqual([]);
  });

  it("a team member who never opened Files gets the team's files from the cron; no drive is created", async () => {
    ravenFile("team-1", "f1", "Quarterly plan.pdf");
    expect(
      await prisma.storageSyncState.count({
        where: { emailAccountId: "sp-a" },
      }),
    ).toBe(0);
    const response = await runCron(
      new Request("http://localhost/api/cron/storage-sync", {
        headers: { authorization: `Bearer ${"cron-secret"}` },
      }) as never,
      { params: Promise.resolve({}) },
    );
    expect(response.status).toBe(200);
    expect(await spaceFiles("sp-a", "team-1", "raven_drive")).toEqual(["f1"]);
    expect(
      await prisma.storageSyncState.count({
        where: { emailAccountId: "sp-a", spaceId: null, source: "raven_drive" },
      }),
    ).toBe(0);
    expect(
      (await prisma.user.findUniqueOrThrow({ where: { id: "sp-a" } }))
        .pdsUserId,
    ).toBeNull();
    expect(hoisted.raven.calls.every((c) => c.path === "/v2/file/list")).toBe(
      true,
    );
  });

  it("several Raven states give one engine connection; a renamed space gives one item with a higher version", async () => {
    await prisma.orgTeam.create({
      data: {
        id: "team-2",
        organizationId: "sp-org",
        name: "Team Two",
        slug: "team-two",
        pdsDriveId: "team-2",
        quotaBytes: 1,
        spaceStatus: "READY",
      },
    });
    await prisma.orgTeamMember.create({
      data: { teamId: "team-2", memberId: "member-sp-a" },
    });
    ravenFile("team-1", "f1", "Quarterly plan.pdf");
    ravenFile("team-2", "f2", "Other plan.pdf");
    await sync("sp-a");
    expect(
      await prisma.storageSyncState.count({
        where: { source: "raven_drive", emailAccountId: "sp-a" },
      }),
    ).toBe(2);
    await step();
    expect(
      await prisma.engineConnection.count({
        where: { source: "raven_drive", sourceRowId: "sp-a", retiredAt: null },
      }),
    ).toBe(1);
    const before = await sentRow("sp-a", "f1");

    await prisma.orgTeam.update({
      where: { id: "team-1" },
      data: { name: "Renamed" },
    });
    await sync("sp-a");
    await step(HOUR);
    const after = await sentRow("sp-a", "f1");
    expect(Number(after.version)).toBeGreaterThan(Number(before.version));
    expect(await engineFileIds("sp-a")).toEqual(["f1", "f2"]);
  });

  it("a limited link: after the person leaves a drive, files still shared singly come back", async () => {
    google.mode = "limited";
    google.addDrive("drive-1", "Made-up drive", "sp-b", "sp-a");
    google.put({
      id: "s-in",
      name: "single.pdf",
      driveId: "drive-1",
      viewers: new Set(["sp-a"]),
    });
    await syncGoogle("sp-a");
    await syncGoogle("sp-a");
    expect(await liveRows("s-in")).toEqual(["drive-1"]);

    google.leave("drive-1", "sp-a");
    await syncGoogle("sp-a");
    await syncGoogle("sp-a");
    expect(await liveRows("s-in")).toEqual([null]);
  });

  it("a first listing that fails leaves the files already shown, until the drive has been listed once", async () => {
    google.addDrive("drive-1", "Made-up drive", "sp-a");
    // Opened before, so Google's own listing still holds it.
    google.put({
      id: "old",
      name: "old.pdf",
      driveId: "drive-1",
      viewers: new Set(["sp-a"]),
    });
    // Before spaces existed, a Shared Drive's file was an own row.
    await prisma.storageFile.create({
      data: {
        connectionKey: "sp-conn-a",
        source: "google",
        emailAccountId: "sp-a",
        driveConnectionId: "sp-conn-a",
        fileId: "old",
        name: "old.pdf",
        folderPath: "/",
      },
    });
    google.failNext(
      (url) => url.searchParams.get("corpora") === "drive",
      () => new Response("{}", { status: 500 }),
      5,
    );
    await syncGoogle("sp-a");
    expect(await liveRows("old")).toEqual([null]);
    google.clearFailures();
    await syncGoogle("sp-a");
    expect(await liveRows("old")).toEqual(["drive-1"]);
  });

  it("a rejected change token relists the drive; it does not remove it", async () => {
    google.addDrive("drive-1", "Made-up drive", "sp-a");
    google.put({ id: "g1", name: "kept.pdf", driveId: "drive-1" });
    await syncGoogle("sp-a");
    google.failNext(
      (url) =>
        url.pathname.endsWith("/changes") && url.searchParams.has("driveId"),
      () => new Response("{}", { status: 404 }),
    );
    await syncGoogle("sp-a");
    expect(await spaceFiles("sp-a", "drive-1")).toEqual(["g1"]);
    expect(
      await prisma.storageSyncState.count({ where: { spaceId: "drive-1" } }),
    ).toBe(1);
  });

  it("a 403 with no known reason removes nothing; a permission reason does", async () => {
    google.addDrive("drive-1", "Made-up drive", "sp-a");
    google.put({ id: "g1", name: "kept.pdf", driveId: "drive-1" });
    await syncGoogle("sp-a");
    google.failNext(
      () => true,
      () => new Response("<html>denied</html>", { status: 403 }),
      100,
    );
    await syncGoogle("sp-a");
    google.clearFailures();
    expect(await spaceFiles("sp-a", "drive-1")).toEqual(["g1"]);

    google.failNext(
      (url) =>
        url.searchParams.has("driveId") && url.pathname.endsWith("/changes"),
      () =>
        new Response(
          JSON.stringify({ error: { errors: [{ reason: "forbidden" }] } }),
          { status: 403 },
        ),
    );
    await syncGoogle("sp-a");
    expect(await spaceFiles("sp-a", "drive-1")).toEqual([]);
  });

  it("a drive that could not be checked is looked for again with the next pass", async () => {
    google.mode = "limited";
    google.addDrive("drive-1", "Made-up drive", "sp-a");
    google.put({ id: "g1", name: "found.pdf", driveId: "drive-1" });
    google.failNext(
      "startPageToken?supportsAllDrives=true&driveId=drive-1",
      () => new Response("{}", { status: 500 }),
      4,
    );
    await syncGoogle("sp-a");
    expect(await spaceFiles("sp-a", "drive-1")).toEqual([]);
    google.clearFailures();
    await syncGoogle("sp-a");
    expect(await spaceFiles("sp-a", "drive-1")).toEqual(["g1"]);
  });

  it("mailboxes that will not sync do not take the cron's places", async () => {
    ravenFile("team-1", "f1", "Quarterly plan.pdf");
    const org = await prisma.organization.findUniqueOrThrow({
      where: { id: "sp-org" },
    });
    for (let i = 0; i < 22; i++) {
      const id = `sp-off-${i}`;
      await prisma.user.create({
        data: { id, email: `${id}@example.invalid` },
      });
      const account = await prisma.account.create({
        data: { userId: id, provider: "google", providerAccountId: id },
      });
      await prisma.emailAccount.create({
        data: {
          id,
          email: `${id}@example.invalid`,
          userId: id,
          accountId: account.id,
        },
      });
      const member = await prisma.member.create({
        data: { organizationId: org.id, emailAccountId: id },
      });
      await prisma.orgTeamMember.create({
        data: { teamId: "team-1", memberId: member.id },
      });
    }
    try {
      await runCron(
        new Request("http://localhost/api/cron/storage-sync", {
          headers: { authorization: "Bearer cron-secret" },
        }) as never,
        { params: Promise.resolve({}) },
      );
      expect(await spaceFiles("sp-a", "team-1", "raven_drive")).toEqual(["f1"]);
    } finally {
      await prisma.orgTeamMember.deleteMany({
        where: { member: { emailAccountId: { startsWith: "sp-off-" } } },
      });
      await prisma.member.deleteMany({
        where: { emailAccountId: { startsWith: "sp-off-" } },
      });
      await prisma.user.deleteMany({
        where: { id: { startsWith: "sp-off-" } },
      });
    }
  });

  it("one mailbox with 200 Shared Drives cannot use up the cron run: the others are read within two runs, all drives in the end", async () => {
    const others = ["sp-x1", "sp-x2", "sp-x3"];
    const drives = Array.from({ length: 200 }, (_, i) => `big-${i}`);
    for (const driveId of drives) {
      google.addDrive(driveId, `Made-up drive ${driveId}`, "sp-a");
      google.put({ id: `file-${driveId}`, name: "a.pdf", driveId });
    }
    for (const id of others) {
      await prisma.user.create({
        data: { id, email: `${id}@example.invalid` },
      });
      const account = await prisma.account.create({
        data: { userId: id, provider: "google", providerAccountId: id },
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
          id: `conn-${id}`,
          provider: "google",
          email: `${id}@example.invalid`,
          emailAccountId: id,
          accessToken: "made-up",
          refreshToken: "made-up",
        },
      });
      google.addDrive(`drive-${id}`, "Made-up other drive", id);
      google.put({ id: `file-${id}`, name: "o.pdf", driveId: `drive-${id}` });
    }
    // Every call to Google takes one made-up second.
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(clock);
    vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
      if (!String(url).includes("googleapis.com"))
        return engine.fetch(url, init);
      vi.setSystemTime(Date.now() + 1000);
      return google.fetch(url, init);
    });
    // A run has 300 seconds in all; the made-up clock must show it stopped in time.
    const cron = async () => {
      const began = Date.now();
      await runCron(
        new Request("http://localhost/api/cron/storage-sync", {
          headers: { authorization: "Bearer cron-secret" },
        }) as never,
        { params: Promise.resolve({}) },
      );
      expect(Date.now() - began).toBeLessThan(200_000);
    };
    const driveRows = async (emailAccountId: string) =>
      prisma.storageFile.count({
        where: { emailAccountId, spaceId: { not: null }, deletedAt: null },
      });
    try {
      await cron();
      await cron();
      for (const id of others) expect(await driveRows(id)).toBe(1);
      let runs = 2;
      while ((await driveRows("sp-a")) < 200 && runs < 30) {
        await cron();
        runs += 1;
      }
      expect(await driveRows("sp-a")).toBe(200);
    } finally {
      vi.useRealTimers();
      await prisma.user.deleteMany({ where: { id: { in: others } } });
    }
  });

  it("an own pass never takes the space away from a drive's rows, also when its skip list is stale", async () => {
    google.addDrive("drive-1", "Made-up drive", "sp-a");
    google.put({
      id: "g1",
      name: "shared.pdf",
      driveId: "drive-1",
      viewers: new Set(["sp-a"]),
    });
    await syncGoogle("sp-a");
    expect(await liveRows("g1")).toEqual(["drive-1"]);

    const connection = await prisma.driveConnection.findFirstOrThrow({
      where: { emailAccountId: "sp-a" },
    });
    await syncStorageConnection({
      target: {
        source: "google",
        emailAccountId: "sp-a",
        driveConnectionId: connection.id,
      },
      run: (cursor, onPage) =>
        runGoogleSource({ token: "tok-sp-a", cursor: null, onPage }),
      logger,
    });
    expect(await liveRows("g1")).toEqual(["drive-1"]);
    const row = await prisma.storageFile.findFirstOrThrow({
      where: { fileId: "g1" },
    });
    expect(row.spaceName).toBe("Made-up drive");
  });

  it("a drive removed by another run while this run reads drives is not left out of the own pass", async () => {
    google.addDrive("drive-1", "First", "sp-a");
    google.addDrive("drive-2", "Second", "sp-a");
    google.put({
      id: "s-in",
      name: "single.pdf",
      driveId: "drive-1",
      viewers: new Set(["sp-a"]),
    });
    google.put({ id: "b1", name: "b1.pdf", driveId: "drive-2" });
    await syncGoogle("sp-a");
    await syncGoogle("sp-a");

    const held = google.gate(
      (url) =>
        url.pathname.endsWith("/changes") &&
        url.searchParams.get("driveId") === "drive-2",
    );
    const running = syncGoogle("sp-a");
    await held.reached;
    // Another run finds drive-1 lost and removes it.
    google.leave("drive-1", "sp-a");
    await removeGoogleSpace({ linkKey: "sp-conn-a", driveId: "drive-1" });
    held.release();
    await running;
    expect(await liveRows("s-in")).toEqual([null]);
  });

  it("an own pass that is running when a drive is removed cannot save its cursor over the emptied one", async () => {
    google.addDrive("drive-1", "First", "sp-a");
    google.put({ id: "mine", name: "mine.pdf", owner: "sp-a" });
    await syncGoogle("sp-a");
    await syncGoogle("sp-a");
    await prisma.storageSyncState.updateMany({
      where: { connectionKey: "sp-conn-a" },
      data: { cursor: null },
    });

    const held = google.gate(
      (url) =>
        url.pathname.endsWith("/files") &&
        !url.searchParams.has("driveId") &&
        !url.searchParams.has("corpora"),
    );
    const running = passOf("own", "sp-a", "drive-1");
    await held.reached;
    await removeGoogleSpace({ linkKey: "sp-conn-a", driveId: "drive-1" });
    held.release();
    await running;
    const own = await prisma.storageSyncState.findUniqueOrThrow({
      where: { connectionKey: "sp-conn-a" },
    });
    expect(own.cursor).toBeNull();
  });

  it("a limited link's drives are kept before its own cursor is saved", async () => {
    google.mode = "limited";
    google.addDrive("drive-1", "Made-up drive", "sp-a");
    google.put({ id: "g1", name: "found.pdf", driveId: "drive-1" });
    await syncGoogle("sp-a");
    const drive = await prisma.storageSyncState.findUniqueOrThrow({
      where: { connectionKey: "sp-conn-a:drive-1" },
    });
    const own = await prisma.storageSyncState.findUniqueOrThrow({
      where: { connectionKey: "sp-conn-a" },
    });
    expect(drive.createdAt.getTime()).toBeLessThan(
      own.lastSyncAt?.getTime() ?? 0,
    );
  });

  it("an unfinished search for drives never blocks the person's own listing or sweep", async () => {
    google.mode = "limited";
    google.put({ id: "mine", name: "mine.pdf", owner: "sp-a" });
    google.put({ id: "gone", name: "gone.pdf", owner: "sp-a" });
    await syncGoogle("sp-a");
    expect(await liveRows("gone")).toEqual([null]);

    google.remove("gone");
    google.incompleteSearch = true;
    await prisma.storageSyncState.updateMany({
      where: { connectionKey: "sp-conn-a" },
      data: { cursor: null },
    });
    await syncGoogle("sp-a");
    expect(await liveRows("gone")).toEqual([]);
    expect(await liveRows("mine")).toEqual([null]);
    // Discovery is repeated with the next pass.
    const own = await prisma.storageSyncState.findUniqueOrThrow({
      where: { connectionKey: "sp-conn-a" },
    });
    expect(own.cursor).toBeNull();
  });

  it("no file name, space name or address in a log line", async () => {
    ravenFile("team-1", "f1", "Secret Plan.pdf");
    google.addDrive("drive-1", "Secret Drive", "sp-a");
    google.put({ id: "g1", name: "Secret Sheet.pdf", driveId: "drive-1" });
    await prisma.orgTeam.update({
      where: { id: "team-1" },
      data: { name: "Secret Team" },
    });
    await sync("sp-a");
    google.failNext(
      "/changes",
      () => new Response("Secret Plan sp-a@example.invalid", { status: 500 }),
      3,
    );
    google.put({ id: "g2", name: "Secret Later.pdf", driveId: "drive-1" });
    await syncGoogle("sp-a");
    google.leave("drive-1", "sp-a");
    await syncGoogle("sp-a");
    await step();
    expect(logged.length).toBeGreaterThan(0);
    expect(logged.join("\n")).not.toMatch(/Secret|example\.invalid/i);
  });
});

async function seed() {
  await prisma.organization.create({
    data: { id: "sp-org", name: "Made-up org", slug: "sp-org" },
  });
  for (const id of people) {
    const userId = id === "sp-a2" ? "sp-a" : id;
    if (id !== "sp-a2")
      await prisma.user.create({
        data: {
          id: userId,
          email: `${userId}@example.invalid`,
          ravenDriveEnabled: true,
        },
      });
    const account = await prisma.account.create({
      data: { userId, provider: "google", providerAccountId: `${id}-google` },
    });
    await prisma.emailAccount.create({
      data: {
        id,
        email: `${id}@example.invalid`,
        userId,
        accountId: account.id,
      },
    });
    await prisma.member.create({
      data: {
        id: `member-${id}`,
        organizationId: "sp-org",
        emailAccountId: id,
      },
    });
    if (id !== "sp-a2")
      await prisma.driveConnection.create({
        data: {
          id: `sp-conn-${id.slice(3)}`,
          provider: "google",
          email: `${id}@example.invalid`,
          emailAccountId: id,
          accessToken: "made-up",
          refreshToken: "made-up",
        },
      });
  }
  await prisma.orgTeam.create({
    data: {
      id: "team-1",
      organizationId: "sp-org",
      name: "Team One",
      slug: "team-one",
      pdsDriveId: "team-1",
      quotaBytes: 1,
      spaceStatus: "READY",
    },
  });
  await prisma.orgTeamMember.create({
    data: { teamId: "team-1", memberId: "member-sp-a" },
  });
}

function ravenFile(
  spaceId: string,
  fileId: string,
  name: string,
  folder = "/",
) {
  const parent = folder === "/" ? "root" : "folder-1";
  const root = hoisted.raven.items.get(`${spaceId}:root`) ?? [];
  if (folder !== "/" && !root.some((i) => i.file_id === "folder-1"))
    root.push({ file_id: "folder-1", name: folder.slice(1), type: "folder" });
  hoisted.raven.items.set(`${spaceId}:root`, root);
  const items = hoisted.raven.items.get(`${spaceId}:${parent}`) ?? [];
  if (parent !== "root" || !items.includes(root[0]))
    items.push({ file_id: fileId, name });
  hoisted.raven.items.set(`${spaceId}:${parent}`, items);
}

function ravenRow(
  emailAccountId: string,
  spaceId: string,
  fileId: string,
  name: string,
): Prisma.StorageFileUncheckedCreateInput {
  return {
    connectionKey: `raven:${emailAccountId}`,
    source: "raven_drive",
    emailAccountId,
    fileId,
    name,
    spaceId,
    spaceName: "Team One team space",
    folderPath: "/",
  };
}

async function sync(emailAccountId: string) {
  return syncStorageForEmailAccount({
    emailAccountId,
    includeRaven: false,
    logger,
  });
}

async function syncGoogle(emailAccountId: string) {
  const connection = await prisma.driveConnection.findFirstOrThrow({
    where: { emailAccountId },
  });
  return syncGoogleConnection({ connection, emailAccountId, logger });
}

async function passOf(
  pass: "own" | "drive",
  emailAccountId: string,
  driveId: string,
) {
  const connection = await prisma.driveConnection.findFirstOrThrow({
    where: { emailAccountId },
  });
  const token = `tok-${emailAccountId}`;
  const base = {
    source: "google",
    emailAccountId,
    driveConnectionId: connection.id,
  } as const;
  if (pass === "own")
    return syncStorageConnection({
      target: base,
      run: (cursor, onPage) =>
        runGoogleSource({
          token,
          cursor,
          skipDriveIds: new Set([driveId]),
          onPage,
        }),
      logger,
    });
  return syncStorageConnection({
    target: { ...base, spaceId: driveId, spaceName: "Made-up drive" },
    run: (cursor, onPage) =>
      runGoogleSource({ token, cursor, driveId, onPage }),
    logger,
  });
}

function list(userId: string, extra: Record<string, string> = {}) {
  return searchStorageFiles({
    userId,
    filters: storageSearchSchema.parse(extra),
    withSources: true,
  });
}

async function spaceFiles(
  emailAccountId: string,
  spaceId: string,
  source = "google",
) {
  const rows = await prisma.storageFile.findMany({
    where: { emailAccountId, spaceId, source, deletedAt: null },
    orderBy: { fileId: "asc" },
  });
  return rows.map((r) => r.fileId);
}

async function liveRows(fileId: string) {
  const rows = await prisma.storageFile.findMany({
    where: { fileId, deletedAt: null },
  });
  return rows.map((r) => r.spaceId);
}

function frozenClock(afterMs = 0) {
  return createRunClock(new Date(clock.getTime() + afterMs), () => 0, 60_000);
}

async function step(afterMs = 0) {
  clock = new Date(clock.getTime() + afterMs);
  await runStoreFeeds(clock, frozenClock());
  await runEngineSync(clock, frozenClock());
}

async function sentRow(sourceRowId: string, messageId: string) {
  const linked = await prisma.engineConnection.findFirstOrThrow({
    where: { sourceRowId, source: "raven_drive", retiredAt: null },
  });
  return prisma.engineMailItem.findUniqueOrThrow({
    where: { connectionId_messageId: { connectionId: linked.id, messageId } },
  });
}

async function engineFileIds(sourceRowId: string) {
  const rows = await prisma.engineConnection.findMany({
    where: { sourceRowId, source: "raven_drive" },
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
  await prisma.storageFile.deleteMany({
    where: { emailAccountId: { in: [...people] } },
  });
  await prisma.storageSyncState.deleteMany({
    where: { emailAccountId: { in: [...people] } },
  });
  await prisma.organization.deleteMany({ where: { id: "sp-org" } });
  await prisma.user.deleteMany({ where: { id: { in: ["sp-a", "sp-b"] } } });
}

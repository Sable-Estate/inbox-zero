import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/utils/mcp/account-selection", () => ({
  resolveMcpEmailAccount: vi.fn(async () => ({
    id: "ea1",
    email: "sam@gashley.com",
    provider: "microsoft",
  })),
}));
vi.mock("@/utils/mcp/email-tools", () => ({ mcpAccountSelectorShape: {} }));
vi.mock("@/utils/prisma");
vi.mock("@/utils/redis", async () => {
  const { createMemoryRedis } = await import("@/utils/__mocks__/memory-redis");
  return { redis: createMemoryRedis() };
});
vi.mock("@/utils/mcp/drive-link", () => ({
  assertDriveLinkActive: vi.fn(async () => undefined),
  checkDriveAccountMatch: vi.fn(async () => ({ ok: true })),
}));

import prisma from "@/utils/prisma";
import { DriveFileError } from "@/utils/mcp/drive-read";
import { wopiFileRef } from "@/utils/collabora/token";
import {
  RESTORE_OPEN_MESSAGE,
  listFileVersions,
  openFileVersion,
  readDriveFileVersionForMcp,
  restoreFileVersion,
} from "@/utils/mcp/pds-versions";
import { MAX_READ_BYTES } from "@/utils/mcp/read-attachment";
import { createScopedLogger } from "@/utils/logger";

const base = { userId: "u" };
const RESTORE_LOCK = "wopi-lock:drive-restore:mine:f1";
const DOWNLOAD_URL =
  "https://files.example/signed-secret/v?Signature=topsecret";

type Revision = {
  revision_id: string;
  size: number;
  creator_id?: string;
  is_latest_version?: boolean;
};

function makeRevisions(file: string, count: number): Revision[] {
  return Array.from({ length: count }, (_, i) => ({
    revision_id: `${file}-r${count - i}`,
    size: 10 * (count - i),
    created_at: `2026-12-01T10:${String(i % 60).padStart(2, "0")}:00Z`,
    creator_id: i === 0 ? "pds-sam" : undefined,
    is_latest_version: i === 0,
  }));
}

function drive(files: Record<string, Revision[]>) {
  const calls: { url: string; body: Record<string, any> }[] = [];
  const fetchFn = vi.fn(async (url: string, init?: RequestInit) => {
    if (url.startsWith("https://files.example/"))
      return new Response("old text", { status: 200 });
    const body = JSON.parse(String(init?.body));
    calls.push({ url, body });
    const path = url.slice(url.indexOf("/v2/"));
    if (path === "/v2/user/search")
      return Response.json({
        items: [{ user_id: "pds-sam", email: "sam@gashley.com" }],
      });
    if (path === "/v2/drive/list")
      return Response.json({ items: [{ drive_id: "mine" }] });
    const revisions = files[body.file_id];
    if (path === "/v2/file/get") {
      if (!revisions || !["mine", "team-9"].includes(body.drive_id))
        return Response.json({ code: "NotFound.File" }, { status: 404 });
      return Response.json({
        name: "notes.txt",
        type: body.file_id === "folder1" ? "folder" : "file",
        content_type: "text/plain",
      });
    }
    if (!revisions)
      return Response.json({ code: "NotFound.File" }, { status: 404 });
    if (path === "/v2/file/list_revision") {
      const start = body.marker ? Number(body.marker) : 0;
      const items = revisions.slice(start, start + body.limit);
      const next = start + body.limit < revisions.length;
      return Response.json({
        items,
        ...(next ? { next_marker: String(start + body.limit) } : {}),
      });
    }
    if (path === "/v2/file/get_revision")
      return Response.json({ download_url: DOWNLOAD_URL });
    if (path === "/v2/file/restore_revision") {
      const source = revisions.find((r) => r.revision_id === body.revision_id)!;
      for (const r of revisions) r.is_latest_version = false;
      revisions.unshift({
        revision_id: `new-${revisions.length}`,
        size: source.size,
        is_latest_version: true,
      });
      return Response.json({});
    }
    return Response.json({});
  }) as unknown as typeof fetch;
  return { calls, fetchFn };
}

describe("file versions", () => {
  beforeEach(async () => {
    const { redis } = await import("@/utils/redis");
    (redis as unknown as { store: Map<string, string> }).store.clear();
    vi.clearAllMocks();
    vi.stubEnv("PDS_DOMAIN_ID", "gfm");
    vi.stubEnv("PDS_ACCESS_KEY_ID", "kid");
    vi.stubEnv("PDS_ACCESS_KEY_SECRET", "secret");
    vi.stubEnv("PDS_API_KEY", "");
    vi.stubEnv("PDS_API_KEY_OWNER_EMAILS", "");
    vi.mocked(prisma.user.findUnique).mockResolvedValue({
      pdsUserId: "pds-sam",
      ravenDriveEnabled: true,
    } as never);
    vi.mocked(prisma.orgTeamMember.findMany).mockResolvedValue([]);
    vi.mocked(prisma.user.findMany).mockResolvedValue([
      { pdsUserId: "pds-sam", name: "Sam Example" },
    ] as never);
  });

  it("lists newest first with the creator's name when known", async () => {
    const { fetchFn } = drive({ f1: makeRevisions("f1", 3) });
    const result = await listFileVersions({ ...base, fetchFn, itemId: "f1" });
    expect(result.versions.map((v) => v.id)).toEqual([
      "f1-r3",
      "f1-r2",
      "f1-r1",
    ]);
    expect(result.versions[0]).toMatchObject({
      isLatest: true,
      createdBy: "Sam Example",
    });
    expect(result.versions[1].createdBy).toBeUndefined();
  });

  it("tolerates missing fields: the first item is the current one, an item without an id is left out", async () => {
    const { fetchFn } = drive({
      f1: [
        { revision_id: "a" },
        {} as Revision,
        { revision_id: "b" },
      ] as Revision[],
    });
    const result = await listFileVersions({ ...base, fetchFn, itemId: "f1" });
    expect(result.versions).toEqual([
      expect.objectContaining({ id: "a", isLatest: true }),
      expect.objectContaining({ id: "b", isLatest: false }),
    ]);
  });

  it("pages over 120 versions without losing or repeating one", async () => {
    const { fetchFn } = drive({ f1: makeRevisions("f1", 125) });
    const seen: string[] = [];
    let marker: string | undefined;
    let pages = 0;
    do {
      const page = await listFileVersions({
        ...base,
        fetchFn,
        itemId: "f1",
        marker,
        limit: 50,
      });
      seen.push(...page.versions.map((v) => v.id));
      marker = page.nextMarker;
      pages++;
    } while (marker);
    expect(pages).toBe(3);
    expect(seen).toHaveLength(125);
    expect(new Set(seen).size).toBe(125);
  });

  it("answers a missing file, a folder and a file of someone else the same way", async () => {
    const { fetchFn } = drive({ folder1: [], other: makeRevisions("o", 2) });
    const answers = [];
    for (const itemId of ["missing", "folder1", "root"]) {
      answers.push(
        await listFileVersions({ ...base, fetchFn, itemId }).catch((e) => e),
      );
    }
    for (const answer of answers) {
      expect(answer).toBeInstanceOf(DriveFileError);
      expect(
        (answer as DriveFileError).code === "not_found" ||
          (answer as DriveFileError).code === "root",
      ).toBe(true);
    }
    const hidden = await listFileVersions({
      ...base,
      fetchFn: drive({}).fetchFn,
      itemId: "other",
    }).catch((e) => e);
    expect((hidden as DriveFileError).code).toBe("not_found");
  });

  it("treats a space the person is not on as not found", async () => {
    const { fetchFn, calls } = drive({ f1: makeRevisions("f1", 2) });
    await expect(
      listFileVersions({ ...base, fetchFn, itemId: "f1", spaceId: "team-9" }),
    ).rejects.toMatchObject({ code: "not_found" });
    await expect(
      restoreFileVersion({
        ...base,
        fetchFn,
        itemId: "f1",
        spaceId: "team-9",
        versionId: "f1-r1",
      }),
    ).rejects.toMatchObject({ code: "not_found" });
    expect(calls.some((c) => c.url.includes("revision"))).toBe(false);
  });

  it("a team member removed meanwhile gets not found at once", async () => {
    const team = {
      team: { name: "Fin", pdsDriveId: "team-9", quotaBytes: BigInt(2) },
    };
    vi.mocked(prisma.orgTeamMember.findMany).mockImplementation((async (args: {
      where: { pdsUserId?: unknown };
    }) => (args.where.pdsUserId ? [] : [team])) as never);
    const { fetchFn } = drive({ f1: makeRevisions("f1", 2) });
    const member = await listFileVersions({
      ...base,
      fetchFn,
      itemId: "f1",
      spaceId: "team-9",
    });
    expect(member.versions).toHaveLength(2);
    vi.mocked(prisma.orgTeamMember.findMany).mockResolvedValue([]);
    await expect(
      listFileVersions({ ...base, fetchFn, itemId: "f1", spaceId: "team-9" }),
    ).rejects.toMatchObject({ code: "not_found" });
    await expect(
      openFileVersion({
        ...base,
        fetchFn,
        itemId: "f1",
        spaceId: "team-9",
        versionId: "f1-r1",
      }),
    ).rejects.toMatchObject({ code: "not_found" });
  });

  it("refuses a version id that belongs to another file, for open and restore", async () => {
    const { fetchFn, calls } = drive({
      f1: makeRevisions("f1", 3),
      f2: makeRevisions("f2", 3),
    });
    await expect(
      openFileVersion({ ...base, fetchFn, itemId: "f1", versionId: "f2-r1" }),
    ).rejects.toMatchObject({ code: "not_found" });
    await expect(
      restoreFileVersion({
        ...base,
        fetchFn,
        itemId: "f1",
        versionId: "f2-r1",
      }),
    ).rejects.toMatchObject({ code: "not_found" });
    expect(calls.some((c) => c.url.endsWith("/get_revision"))).toBe(false);
    expect(calls.some((c) => c.url.endsWith("/restore_revision"))).toBe(false);
  });

  it("finds a version past the first page of a long history", async () => {
    const { fetchFn } = drive({ f1: makeRevisions("f1", 125) });
    const opened = await openFileVersion({
      ...base,
      fetchFn,
      itemId: "f1",
      versionId: "f1-r2",
    });
    expect(await new Response(opened.stream).text()).toBe("old text");
  });

  it("never gives the download address to the caller", async () => {
    const { fetchFn } = drive({ f1: makeRevisions("f1", 2) });
    const opened = await openFileVersion({
      ...base,
      fetchFn,
      itemId: "f1",
      versionId: "f1-r1",
    });
    expect(JSON.stringify({ ...opened, stream: undefined })).not.toContain(
      "topsecret",
    );
  });

  it("restores into a new newest version and says which one is current", async () => {
    const { fetchFn, calls } = drive({ f1: makeRevisions("f1", 3) });
    const result = await restoreFileVersion({
      ...base,
      fetchFn,
      itemId: "f1",
      versionId: "f1-r1",
    });
    expect(result.restored).toBe(true);
    expect(result.previous?.id).toBe("f1-r3");
    expect(result.current?.id).toBe("new-3");
    expect(result.current?.isLatest).toBe(true);
    const after = await listFileVersions({ ...base, fetchFn, itemId: "f1" });
    expect(after.versions.map((v) => v.id)).toContain("f1-r3");
    expect(
      calls.filter((c) => c.url.endsWith("/restore_revision")),
    ).toHaveLength(1);
  });

  it("Undo: restoring the version that was current brings it back", async () => {
    const { fetchFn } = drive({ f1: makeRevisions("f1", 3) });
    const first = await restoreFileVersion({
      ...base,
      fetchFn,
      itemId: "f1",
      versionId: "f1-r1",
    });
    const undone = await restoreFileVersion({
      ...base,
      fetchFn,
      itemId: "f1",
      versionId: first.previous!.id,
    });
    expect(undone.restored).toBe(true);
    expect(undone.current?.size).toBe(30);
  });

  it("restoring the version that is already current changes nothing", async () => {
    const { fetchFn, calls } = drive({ f1: makeRevisions("f1", 3) });
    const result = await restoreFileVersion({
      ...base,
      fetchFn,
      itemId: "f1",
      versionId: "f1-r3",
    });
    expect(result).toMatchObject({
      restored: false,
      message: "This version is already current.",
    });
    expect(calls.some((c) => c.url.endsWith("/restore_revision"))).toBe(false);
  });

  it("two presses at once make one restore", async () => {
    const { fetchFn, calls } = drive({ f1: makeRevisions("f1", 3) });
    const [a, b] = await Promise.all([
      restoreFileVersion({
        ...base,
        fetchFn,
        itemId: "f1",
        versionId: "f1-r1",
      }),
      restoreFileVersion({
        ...base,
        fetchFn,
        itemId: "f1",
        versionId: "f1-r1",
      }),
    ]);
    expect(a).toEqual(b);
    expect(
      calls.filter((c) => c.url.endsWith("/restore_revision")),
    ).toHaveLength(1);
  });

  it("a second instance pressing at the same time makes no second restore and reads the newest again", async () => {
    const { redis } = await import("@/utils/redis");
    const { fetchFn, calls } = drive({ f1: makeRevisions("f1", 3) });
    await redis.set(RESTORE_LOCK, "another-server", { ex: 5 });
    const result = await restoreFileVersion({
      ...base,
      fetchFn,
      itemId: "f1",
      versionId: "f1-r1",
    });
    expect(result.restored).toBe(false);
    expect(result.current?.id).toBe("f1-r3");
    expect(calls.some((c) => c.url.endsWith("/restore_revision"))).toBe(false);
    expect(await redis.get(RESTORE_LOCK)).toBe("another-server");
    await redis.del(RESTORE_LOCK);
  });

  it("answers with the newest version as it is after the other restore", async () => {
    const { redis } = await import("@/utils/redis");
    const revisions = makeRevisions("f1", 3);
    const { fetchFn } = drive({ f1: revisions });
    await redis.set(RESTORE_LOCK, "another-server", { ex: 5 });
    let newestReads = 0;
    const racing = vi.fn(async (url: string, init?: RequestInit) => {
      const body = init?.body ? JSON.parse(String(init.body)) : {};
      if (url.endsWith("/v2/file/list_revision") && body.limit === 1) {
        if (++newestReads === 1) {
          for (const r of revisions) r.is_latest_version = false;
          revisions.unshift({
            revision_id: "other-server",
            size: 99,
            is_latest_version: true,
          });
        }
      }
      return fetchFn(url, init);
    }) as unknown as typeof fetch;
    const result = await restoreFileVersion({
      ...base,
      fetchFn: racing,
      itemId: "f1",
      versionId: "f1-r1",
    });
    expect(result.restored).toBe(false);
    expect(result.current?.id).toBe("other-server");
    await redis.del(RESTORE_LOCK);
  });

  it("takes the lock before it reads the newest version", async () => {
    const { redis } = await import("@/utils/redis");
    const { fetchFn } = drive({ f1: makeRevisions("f1", 3) });
    const held: boolean[] = [];
    const watching = vi.fn(async (url: string, init?: RequestInit) => {
      const body = init?.body ? JSON.parse(String(init.body)) : {};
      if (url.endsWith("/v2/file/list_revision") && body.limit === 1)
        held.push((await redis.get(RESTORE_LOCK)) !== null);
      return fetchFn(url, init);
    }) as unknown as typeof fetch;
    await restoreFileVersion({
      ...base,
      fetchFn: watching,
      itemId: "f1",
      versionId: "f1-r1",
    });
    expect(held.length).toBeGreaterThan(0);
    expect(held.every(Boolean)).toBe(true);
    expect(await redis.get(RESTORE_LOCK)).toBeNull();
  });

  it("two people restoring two versions at once make one restore", async () => {
    const { fetchFn, calls } = drive({ f1: makeRevisions("f1", 3) });
    const [a, b] = await Promise.all([
      restoreFileVersion({
        ...base,
        fetchFn,
        itemId: "f1",
        versionId: "f1-r1",
      }),
      restoreFileVersion({
        userId: "u-two",
        fetchFn,
        itemId: "f1",
        versionId: "f1-r2",
      }),
    ]);
    expect([a.restored, b.restored].sort()).toEqual([false, true]);
    expect(
      calls.filter((c) => c.url.endsWith("/restore_revision")),
    ).toHaveLength(1);
    const loser = a.restored ? b : a;
    expect(loser.current?.id).toBeDefined();
  });

  it("gives the lock back only if it still holds it", async () => {
    const { redis } = await import("@/utils/redis");
    const store = (redis as unknown as { store: Map<string, string> }).store;
    const restoreKeys = () =>
      [...store.keys()].filter((key) => key.includes("restore"));
    const { fetchFn } = drive({ f1: makeRevisions("f1", 3) });
    const takenOver = vi.fn(async (url: string, init?: RequestInit) => {
      if (url.endsWith("/v2/file/restore_revision"))
        for (const key of restoreKeys()) store.set(key, "somebody-else");
      return fetchFn(url, init);
    }) as unknown as typeof fetch;
    const result = await restoreFileVersion({
      ...base,
      fetchFn: takenOver,
      itemId: "f1",
      versionId: "f1-r1",
    });
    expect(result.restored).toBe(true);
    expect(restoreKeys().length).toBeGreaterThan(0);
    expect(restoreKeys().map((key) => store.get(key))).toEqual(
      restoreKeys().map(() => "somebody-else"),
    );
    for (const key of restoreKeys()) store.delete(key);
  });

  it("answers politely and changes nothing while somebody has the file open in the editor", async () => {
    const { redis } = await import("@/utils/redis");
    const { fetchFn, calls } = drive({ f1: makeRevisions("f1", 3) });
    const editorLock = `wopi-lock:${wopiFileRef("mine", "f1")}`;
    await redis.set(editorLock, "editor-session", { ex: 60 });
    const result = await restoreFileVersion({
      ...base,
      fetchFn,
      itemId: "f1",
      versionId: "f1-r1",
    });
    expect(result).toMatchObject({
      restored: false,
      message: RESTORE_OPEN_MESSAGE,
    });
    expect(calls.some((c) => c.url.endsWith("/restore_revision"))).toBe(false);
    expect(await redis.get(editorLock)).toBe("editor-session");
    expect(await redis.get(RESTORE_LOCK)).toBeNull();
    await redis.del(editorLock);
  });

  it("holds the editor's lock while it restores and gives it back", async () => {
    const { redis } = await import("@/utils/redis");
    const { fetchFn } = drive({ f1: makeRevisions("f1", 3) });
    const editorLock = `wopi-lock:${wopiFileRef("mine", "f1")}`;
    let during: unknown = null;
    const watching = vi.fn(async (url: string, init?: RequestInit) => {
      if (url.endsWith("/v2/file/restore_revision"))
        during = await redis.get(editorLock);
      return fetchFn(url, init);
    }) as unknown as typeof fetch;
    await restoreFileVersion({
      ...base,
      fetchFn: watching,
      itemId: "f1",
      versionId: "f1-r1",
    });
    expect(during).not.toBeNull();
    expect(await redis.get(editorLock)).toBeNull();
  });

  it("changes nothing when the editor's lock cannot be checked while Redis holds the restore lock", async () => {
    const { redis } = await import("@/utils/redis");
    const { fetchFn, calls } = drive({ f1: makeRevisions("f1", 3) });
    const realSet = redis.set.bind(redis);
    const spy = vi.spyOn(redis, "set").mockImplementation((async (
      key: string,
      ...more: unknown[]
    ) => {
      if (key === RESTORE_LOCK)
        return (realSet as (...a: unknown[]) => unknown)(key, ...more);
      throw new Error("connection reset");
    }) as never);
    await expect(
      restoreFileVersion({
        ...base,
        fetchFn,
        itemId: "f1",
        versionId: "f1-r1",
      }),
    ).rejects.toThrow();
    spy.mockRestore();
    expect(calls.some((c) => c.url.endsWith("/restore_revision"))).toBe(false);
    expect(await redis.get(RESTORE_LOCK)).toBeNull();
  });

  it("renews both locks while a slow restore runs", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    try {
      const { redis } = await import("@/utils/redis");
      const memory = redis as unknown as { ttls: Map<string, number> };
      const { fetchFn } = drive({ f1: makeRevisions("f1", 3) });
      const editorLock = `wopi-lock:${wopiFileRef("mine", "f1")}`;
      let seen: number[] = [];
      const slow = vi.fn(async (url: string, init?: RequestInit) => {
        if (url.endsWith("/v2/file/restore_revision")) {
          memory.ttls.set(RESTORE_LOCK, 1);
          memory.ttls.set(editorLock, 1);
          await vi.advanceTimersByTimeAsync(11_000);
          seen = [memory.ttls.get(RESTORE_LOCK)!, memory.ttls.get(editorLock)!];
        }
        return fetchFn(url, init);
      }) as unknown as typeof fetch;
      await restoreFileVersion({
        ...base,
        fetchFn: slow,
        itemId: "f1",
        versionId: "f1-r1",
      });
      expect(seen[0]).toBeGreaterThan(1);
      expect(seen[1]).toBeGreaterThan(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("starts a restore of its own on the same terms once the first one is done", async () => {
    const { fetchFn, calls } = drive({ f1: makeRevisions("f1", 3) });
    await restoreFileVersion({
      ...base,
      fetchFn,
      itemId: "f1",
      versionId: "f1-r1",
    });
    await restoreFileVersion({
      ...base,
      fetchFn,
      itemId: "f1",
      versionId: "f1-r2",
    });
    expect(
      calls.filter((c) => c.url.endsWith("/restore_revision")),
    ).toHaveLength(2);
  });

  it("still reports the restore when the follow-up read fails", async () => {
    const { fetchFn } = drive({ f1: makeRevisions("f1", 3) });
    let listCalls = 0;
    const flaky = vi.fn(async (url: string, init?: RequestInit) => {
      if (url.endsWith("/v2/file/list_revision") && ++listCalls > 3)
        return new Response("boom", { status: 400 });
      return fetchFn(url, init);
    }) as unknown as typeof fetch;
    const result = await restoreFileVersion({
      ...base,
      fetchFn: flaky,
      itemId: "f1",
      versionId: "f1-r1",
    });
    expect(result.restored).toBe(true);
    expect(result.current).toBeUndefined();
  });

  it("restores within the process when Redis cannot be reached", async () => {
    const { redis } = await import("@/utils/redis");
    const spy = vi
      .spyOn(redis, "set")
      .mockRejectedValue(new Error("connection refused"));
    const { fetchFn, calls } = drive({ f1: makeRevisions("f1", 3) });
    const args = { ...base, fetchFn, itemId: "f1", versionId: "f1-r1" };
    const [a, b] = await Promise.all([
      restoreFileVersion(args),
      restoreFileVersion(args),
    ]);
    spy.mockRestore();
    expect(a.restored).toBe(true);
    expect(b).toEqual(a);
    expect(
      calls.filter((c) => c.url.endsWith("/restore_revision")),
    ).toHaveLength(1);
  });

  it("keeps two versions of one file apart in the process when Redis cannot be reached", async () => {
    const { redis } = await import("@/utils/redis");
    const spy = vi
      .spyOn(redis, "set")
      .mockRejectedValue(new Error("connection refused"));
    const { fetchFn, calls } = drive({ f1: makeRevisions("f1", 3) });
    const [a, b] = await Promise.all([
      restoreFileVersion({
        ...base,
        fetchFn,
        itemId: "f1",
        versionId: "f1-r1",
      }),
      restoreFileVersion({
        ...base,
        fetchFn,
        itemId: "f1",
        versionId: "f1-r2",
      }),
    ]);
    spy.mockRestore();
    expect([a.restored, b.restored].sort()).toEqual([false, true]);
    expect(
      calls.filter((c) => c.url.endsWith("/restore_revision")),
    ).toHaveLength(1);
  });

  it("leaves out an entry without an id and marks the next one as current", async () => {
    const { fetchFn } = drive({
      f1: [
        { revision_id: "", size: 1, is_latest_version: true },
        { revision_id: "f1-r2", size: 2 },
        { revision_id: "f1-r1", size: 3 },
      ] as Revision[],
    });
    const result = await listFileVersions({ ...base, fetchFn, itemId: "f1" });
    expect(result.versions.map((v) => v.id)).toEqual(["f1-r2", "f1-r1"]);
    expect(result.versions[0].isLatest).toBe(true);
  });

  it("refuses to read a version over the read size limit", async () => {
    const revisions = makeRevisions("f1", 2);
    revisions[1].size = MAX_READ_BYTES + 1;
    const big = drive({ f1: revisions });
    await expect(
      readDriveFileVersionForMcp({
        ...base,
        fetchFn: big.fetchFn,
        itemId: "f1",
        versionId: "f1-r1",
        logger: createScopedLogger("test"),
      }),
    ).rejects.toMatchObject({ code: "too_large" });
    const ok = await readDriveFileVersionForMcp({
      ...base,
      fetchFn: drive({ f1: makeRevisions("f1", 2) }).fetchFn,
      itemId: "f1",
      versionId: "f1-r1",
      logger: createScopedLogger("test"),
    });
    expect(ok.file.size).toBe(8);
  });
});

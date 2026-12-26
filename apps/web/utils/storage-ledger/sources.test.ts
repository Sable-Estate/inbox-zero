import { describe, expect, it, vi } from "vitest";
import {
  GoogleDriveLostError,
  listGoogleDrives,
  probeGoogleDrive,
  runGoogleSource,
} from "@/utils/storage-ledger/google-source";
import { runMicrosoftSource } from "@/utils/storage-ledger/microsoft-source";
import { runRavenSource } from "@/utils/storage-ledger/raven-source";
import type { PassPage } from "@/utils/storage-ledger/types";

function json(data: unknown, status = 200, headers: HeadersInit = {}) {
  return new Response(JSON.stringify(data), { status, headers });
}

function router(routes: Record<string, () => Response>) {
  const calls: string[] = [];
  const fetchFn = vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    calls.push(url);
    const key = Object.keys(routes).find((k) => url.includes(k));
    if (!key) throw new Error(`unrouted ${url}`);
    return routes[key]();
  }) as unknown as typeof fetch;
  return { calls, fetchFn };
}

function collector() {
  const pages: PassPage[] = [];
  return {
    pages,
    onPage: async (page: PassPage) => {
      pages.push(page);
    },
  };
}

const noSleep = async () => undefined;

describe("runMicrosoftSource", () => {
  const folder = {
    "/me/drive/items/dir1": () =>
      json({
        id: "dir1",
        name: "Taxes",
        parentReference: { path: "/drive/root:" },
      }),
  };

  it("enumerates first, stores the deltaLink, and skips folders", async () => {
    const { fetchFn } = router({
      ...folder,
      "/root/delta": () =>
        json({
          value: [
            { id: "dir1", name: "Taxes", folder: {} },
            {
              id: "f1",
              name: "a.pdf",
              size: 10,
              file: {
                mimeType: "application/pdf",
                hashes: { quickXorHash: "qx" },
              },
              parentReference: { id: "dir1" },
              webUrl: "https://onedrive/a",
              lastModifiedDateTime: "2026-12-01T00:00:00Z",
              createdBy: { user: { email: "me@example.com" } },
            },
          ],
          "@odata.deltaLink": "https://graph/delta?token=T1",
        }),
    });
    const { pages, onPage } = collector();
    const result = await runMicrosoftSource({
      token: "t",
      cursor: null,
      fetchFn,
      onPage,
    });
    expect(result).toEqual({
      cursor: "https://graph/delta?token=T1",
      full: true,
    });
    expect(pages[0].upserts).toHaveLength(1);
    expect(pages[0].upserts[0]).toMatchObject({
      fileId: "f1",
      folderPath: "/Taxes",
      checksum: "qx",
      ownerEmail: "me@example.com",
    });
  });

  it("with a cursor reads only changes and reports deleted items", async () => {
    const { fetchFn, calls } = router({
      "delta?token=T1": () =>
        json({
          value: [{ id: "f1", deleted: { state: "deleted" } }],
          "@odata.deltaLink": "https://graph/delta?token=T2",
        }),
    });
    const { pages, onPage } = collector();
    const result = await runMicrosoftSource({
      token: "t",
      cursor: "https://graph/delta?token=T1",
      fetchFn,
      onPage,
    });
    expect(result).toEqual({
      cursor: "https://graph/delta?token=T2",
      full: false,
    });
    expect(pages[0].deletedIds).toEqual(["f1"]);
    expect(calls).toHaveLength(1);
  });

  it("starts a fresh enumeration on HTTP 410", async () => {
    let first = true;
    const { fetchFn, calls } = router({
      "token=OLD": () => json({ error: "resyncRequired" }, 410),
      "/root/delta": () => {
        first = false;
        return json({
          value: [],
          "@odata.deltaLink": "https://graph/delta?token=NEW",
        });
      },
    });
    const { onPage } = collector();
    const result = await runMicrosoftSource({
      token: "t",
      cursor: "https://graph/delta?token=OLD",
      fetchFn,
      onPage,
    });
    expect(first).toBe(false);
    expect(result).toEqual({
      cursor: "https://graph/delta?token=NEW",
      full: true,
    });
    expect(calls[0]).toContain("token=OLD");
  });

  it("waits and retries after 429", async () => {
    let n = 0;
    const { fetchFn } = router({
      "/root/delta": () =>
        ++n === 1
          ? json({}, 429, { "retry-after": "2" })
          : json({ value: [], "@odata.deltaLink": "d" }),
    });
    const sleep = vi.fn(noSleep);
    const { onPage } = collector();
    await runMicrosoftSource({
      token: "t",
      cursor: null,
      fetchFn,
      sleep,
      onPage,
    });
    expect(sleep).toHaveBeenCalledWith(2000);
  });
});

describe("runGoogleSource", () => {
  const file = (id: string, extra = {}) => ({
    id,
    name: `${id}.txt`,
    mimeType: "text/plain",
    size: "5",
    parents: ["dirG"],
    webViewLink: `https://drive.google.com/file/d/${id}`,
    md5Checksum: "md5",
    ...extra,
  });
  const dir = {
    "/files/dirG": () => json({ id: "dirG", name: "Contracts" }),
  };

  it("lists everything, then keeps the start page token as cursor", async () => {
    const { fetchFn } = router({
      ...dir,
      "/changes/startPageToken": () => json({ startPageToken: "P1" }),
      "/drive/v3/files?": () => json({ files: [file("g1")] }),
    });
    const { pages, onPage } = collector();
    const result = await runGoogleSource({
      token: "t",
      cursor: null,
      fetchFn,
      onPage,
    });
    expect(result).toEqual({ cursor: "P1", full: true });
    expect(pages[0].upserts[0]).toMatchObject({
      fileId: "g1",
      folderPath: "/Contracts",
      sizeBytes: 5,
      checksum: "md5",
    });
  });

  it("applies changes: removed and trashed files are deleted", async () => {
    const { fetchFn } = router({
      ...dir,
      "/changes?": () =>
        json({
          changes: [
            { fileId: "g1", removed: true },
            { fileId: "g2", file: file("g2", { trashed: true }) },
            { fileId: "g3", file: file("g3") },
          ],
          newStartPageToken: "P2",
        }),
    });
    const { pages, onPage } = collector();
    const result = await runGoogleSource({
      token: "t",
      cursor: "P1",
      fetchFn,
      onPage,
    });
    expect(result).toEqual({ cursor: "P2", full: false });
    expect(pages[0].deletedIds).toEqual(["g1", "g2"]);
    expect(pages[0].upserts.map((e) => e.fileId)).toEqual(["g3"]);
  });

  it("falls back to a full pass when the page token is rejected", async () => {
    const { fetchFn } = router({
      ...dir,
      "/changes?": () => json({ error: "invalid" }, 400),
      "/changes/startPageToken": () => json({ startPageToken: "P9" }),
      "/drive/v3/files?": () => json({ files: [file("g4")] }),
    });
    const { pages, onPage } = collector();
    const result = await runGoogleSource({
      token: "t",
      cursor: "BAD",
      fetchFn,
      onPage,
    });
    expect(result).toEqual({ cursor: "P9", full: true });
    expect(pages[0].upserts).toHaveLength(1);
  });

  it("lists Shared Drive files and resolves their folder names with every Drive call opted in", async () => {
    const { calls, fetchFn } = router({
      "/files/sharedDir": () => json({ id: "sharedDir", name: "Team Drive" }),
      "/changes/startPageToken": () => json({ startPageToken: "P1" }),
      "/drive/v3/files?": () =>
        json({ files: [file("s1", { parents: ["sharedDir"] })] }),
    });
    const { pages, onPage } = collector();
    await runGoogleSource({ token: "t", cursor: null, fetchFn, onPage });

    expect(pages[0].upserts[0]).toMatchObject({
      fileId: "s1",
      folderPath: "/Team Drive",
    });
    expect(calls).toHaveLength(3);
    for (const url of calls) {
      expect(new URL(url).searchParams.get("supportsAllDrives")).toBe("true");
    }
    const list = calls.find((url) => url.includes("/drive/v3/files?"));
    expect(
      new URL(list as string).searchParams.get("includeItemsFromAllDrives"),
    ).toBe("true");

    const changes = router({
      "/files/sharedDir": () => json({ id: "sharedDir", name: "Team Drive" }),
      "/changes?": () =>
        json({
          changes: [
            { fileId: "s2", file: file("s2", { parents: ["sharedDir"] }) },
          ],
          newStartPageToken: "P2",
        }),
    });
    await runGoogleSource({
      token: "t",
      cursor: "P1",
      fetchFn: changes.fetchFn,
      onPage,
    });
    for (const url of changes.calls) {
      expect(new URL(url).searchParams.get("supportsAllDrives")).toBe("true");
    }
    const changeCall = changes.calls.find((url) => url.includes("/changes?"));
    expect(
      new URL(changeCall as string).searchParams.get(
        "includeItemsFromAllDrives",
      ),
    ).toBe("true");
  });

  it("returns only what the API shows a drive.file connection", async () => {
    const { fetchFn } = router({
      "/changes/startPageToken": () => json({ startPageToken: "P1" }),
      "/drive/v3/files?": () => json({ files: [] }),
    });
    const { pages, onPage } = collector();
    await runGoogleSource({ token: "t", cursor: null, fetchFn, onPage });
    expect(pages[0].upserts).toEqual([]);
  });
});

describe("runRavenSource", () => {
  it("walks folders with marker paging and builds folder paths", async () => {
    const listFolder = vi.fn(async ({ folderId, marker }) => {
      if (folderId === "root" && !marker)
        return {
          items: [
            { file_id: "d1", name: "Invoices", type: "folder" },
            { file_id: "r1", name: "root.pdf", type: "file", size: 1 },
          ],
          nextMarker: "m2",
        };
      if (folderId === "root")
        return { items: [{ file_id: "r2", name: "two.pdf", type: "file" }] };
      return {
        items: [
          { file_id: "i1", name: "inv.pdf", type: "file", content_hash: "h" },
        ],
      };
    });
    const { pages, onPage } = collector();
    const result = await runRavenSource({ listFolder, onPage });
    expect(result).toEqual({ cursor: null, full: true });
    const all = pages.flatMap((p) => p.upserts);
    expect(all.map((e) => [e.fileId, e.folderPath])).toEqual([
      ["r1", "/"],
      ["r2", "/"],
      ["i1", "/Invoices"],
    ]);
    expect(all[2].checksum).toBe("h");
  });
});

describe("Google Shared Drives", () => {
  const sharedFile = (id: string, extra: Record<string, unknown> = {}) => ({
    id,
    name: `${id}.pdf`,
    mimeType: "application/pdf",
    driveId: "d1",
    parents: ["d1"],
    ...extra,
  });

  it("lists one drive with corpora=drive and its own start token, and stops the path at the drive root", async () => {
    const { calls, fetchFn } = router({
      "/changes/startPageToken": () => json({ startPageToken: "D1" }),
      "/drive/v3/files?": () =>
        json({
          files: [sharedFile("s1"), sharedFile("s2", { parents: ["dir"] })],
        }),
      "/files/dir": () =>
        json({ id: "dir", name: "Plans", parents: ["d1"], driveId: "d1" }),
    });
    const { pages, onPage } = collector();
    const result = await runGoogleSource({
      token: "t",
      cursor: null,
      driveId: "d1",
      fetchFn,
      onPage,
    });
    expect(result).toEqual({ cursor: "D1", full: true });
    expect(pages[0].upserts.map((e) => e.folderPath)).toEqual(["/", "/Plans"]);
    const list = new URL(
      calls.find((u) => u.includes("/drive/v3/files?")) as string,
    );
    expect(list.searchParams.get("corpora")).toBe("drive");
    expect(list.searchParams.get("driveId")).toBe("d1");
    const start = new URL(
      calls.find((u) => u.includes("startPageToken")) as string,
    );
    expect(start.searchParams.get("driveId")).toBe("d1");
  });

  it("reads the drive's changes with driveId and reports a drive that is gone", async () => {
    const changes = router({
      "/changes?": () =>
        json({
          changes: [{ fileId: "x", removed: true }],
          newStartPageToken: "D2",
        }),
    });
    const { pages, onPage } = collector();
    await runGoogleSource({
      token: "t",
      cursor: "D1",
      driveId: "d1",
      fetchFn: changes.fetchFn,
      onPage,
    });
    expect(new URL(changes.calls[0]).searchParams.get("driveId")).toBe("d1");
    expect(pages[0].deletedIds).toEqual(["x"]);

    const gone = router({
      "/changes/startPageToken": () => json({}, 404),
      "/changes?": () => json({}, 404),
    });
    await expect(
      runGoogleSource({
        token: "t",
        cursor: "D1",
        driveId: "d1",
        fetchFn: gone.fetchFn,
        onPage,
      }),
    ).rejects.toBeInstanceOf(GoogleDriveLostError);
  });

  it("never calls an incompleteSearch listing full", async () => {
    const { fetchFn } = router({
      "/changes/startPageToken": () => json({ startPageToken: "P1" }),
      "/drive/v3/files?": () => json({ files: [], incompleteSearch: true }),
    });
    const { onPage } = collector();
    expect(
      await runGoogleSource({ token: "t", cursor: null, fetchFn, onPage }),
    ).toEqual({ cursor: null, full: false });
  });

  it("leaves files of drives read on their own to those passes, and reports the drives it sees", async () => {
    const { fetchFn } = router({
      "/changes/startPageToken": () => json({ startPageToken: "P1" }),
      "/drive/v3/files?": () =>
        json({
          files: [
            sharedFile("in-drive"),
            sharedFile("single", { driveId: "other", parents: ["other"] }),
            { id: "mine", name: "m.pdf", mimeType: "application/pdf" },
          ],
        }),
    });
    const { pages, onPage } = collector();
    const seen: string[] = [];
    await runGoogleSource({
      token: "t",
      cursor: null,
      skipDriveIds: new Set(["d1"]),
      findDrives: true,
      onDriveSeen: (id) => seen.push(id),
      fetchFn,
      onPage,
    });
    expect(pages[0].upserts.map((e) => e.fileId)).toEqual(["single", "mine"]);
    expect([...new Set(seen)]).toEqual(["d1", "other"]);
  });

  it("lists every page of drives; a refusal that is no rate limit means a limited link", async () => {
    let page = 0;
    const full = router({
      "/drives": () =>
        json(
          page++ === 0
            ? { drives: [{ id: "a", name: "A" }], nextPageToken: "n" }
            : { drives: [{ id: "b" }] },
        ),
    });
    expect(
      await listGoogleDrives({ token: "t", fetchFn: full.fetchFn }),
    ).toEqual({
      kind: "all",
      drives: [
        { id: "a", name: "A" },
        { id: "b", name: "" },
      ],
    });

    const limited = router({
      "/drives": () =>
        json(
          { error: { errors: [{ reason: "insufficientPermissions" }] } },
          403,
        ),
    });
    expect(
      await listGoogleDrives({ token: "t", fetchFn: limited.fetchFn }),
    ).toEqual({ kind: "limited" });

    const rate = router({
      "/drives": () =>
        json({ error: { errors: [{ reason: "rateLimitExceeded" }] } }, 403),
    });
    await expect(
      listGoogleDrives({ token: "t", fetchFn: rate.fetchFn, sleep: noSleep }),
    ).rejects.toMatchObject({ status: 403 });
    // A 403 rate limit is retried like a 429.
    expect(rate.calls).toHaveLength(4);
    const five = router({ "/drives": () => json({}, 500) });
    await expect(
      listGoogleDrives({ token: "t", fetchFn: five.fetchFn }),
    ).rejects.toMatchObject({ status: 500 });
  });

  it("reads the error reason before the body is cut at 300 characters", async () => {
    const body = JSON.stringify({
      error: {
        message: "x".repeat(600),
        errors: [{ reason: "userRateLimitExceeded" }],
      },
    });
    const { fetchFn } = router({
      "/changes/startPageToken": () => new Response(body, { status: 403 }),
    });
    await expect(
      probeGoogleDrive({ token: "t", driveId: "d1", fetchFn, sleep: noSleep }),
    ).rejects.toMatchObject({ status: 403, reason: "userRateLimitExceeded" });
  });

  it("probes a drive: 404 and a plain refusal are lost, a rate limit is not", async () => {
    const lost = router({ "/changes/startPageToken": () => json({}, 404) });
    expect(
      await probeGoogleDrive({
        token: "t",
        driveId: "d",
        fetchFn: lost.fetchFn,
      }),
    ).toBe("lost");
    const ok = router({
      "/changes/startPageToken": () => json({ startPageToken: "1" }),
    });
    expect(
      await probeGoogleDrive({ token: "t", driveId: "d", fetchFn: ok.fetchFn }),
    ).toBe("reachable");
  });
});

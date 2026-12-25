import { EMAIL_ATTACHMENT_LIMITS } from "@inboxzero/email-editor/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EMAIL_ACCOUNT_HEADER } from "@/utils/config";
import type { RavenDriveFileItem } from "@/app/api/user/raven-drive/files/route";
import {
  downloadRavenDriveFile,
  fetchRavenDriveFolderPage,
  filterAndOrderDriveItems,
  formatDriveFileSize,
  formatDriveUpdatedDate,
  RavenDriveError,
  reduceRavenDriveFolderState,
  type RavenDriveFolderState,
} from "./raven-drive-picker";

const folderA: RavenDriveFileItem = {
  id: "folder-a",
  name: "Invoices",
  kind: "folder",
  updatedAt: "2026-12-01T10:00:00Z",
};
const fileB: RavenDriveFileItem = {
  id: "file-b",
  name: "Budget.xlsx",
  kind: "file",
  size: 2048,
  updatedAt: "2026-12-02T10:00:00Z",
};
const fileC: RavenDriveFileItem = {
  id: "file-c",
  name: "Contract.pdf",
  kind: "file",
  size: 3 * 1024 * 1024,
  updatedAt: "2026-12-03T10:00:00Z",
};

describe("reduceRavenDriveFolderState", () => {
  it("transitions through loading, ready, paging, and errors while ignoring stale folder responses", () => {
    const loading: RavenDriveFolderState = {
      status: "loading",
      folderId: "root",
    };
    const stale = reduceRavenDriveFolderState(loading, {
      type: "load-success",
      folderId: "other-folder",
      items: [fileB],
      nextMarker: null,
    });
    expect(stale).toEqual(loading);

    const ready = reduceRavenDriveFolderState(loading, {
      type: "load-success",
      folderId: "root",
      items: [folderA, fileB],
      nextMarker: "m2",
    });
    expect(ready).toEqual({
      status: "ready",
      folderId: "root",
      items: [folderA, fileB],
      nextMarker: "m2",
      pageState: { status: "idle" },
    });

    const loadingMore = reduceRavenDriveFolderState(ready, {
      type: "load-more-start",
      folderId: "root",
    });
    expect(loadingMore.status === "ready" && loadingMore.pageState.status).toBe(
      "loading-more",
    );

    // Appending page 2 deduplicates any overlapping item IDs.
    const paged = reduceRavenDriveFolderState(loadingMore, {
      type: "load-more-success",
      folderId: "root",
      items: [fileB, fileC],
      nextMarker: null,
    });
    expect(paged).toEqual({
      status: "ready",
      folderId: "root",
      items: [folderA, fileB, fileC],
      nextMarker: null,
      pageState: { status: "idle" },
    });

    const moreError = reduceRavenDriveFolderState(loadingMore, {
      type: "load-more-error",
      folderId: "root",
    });
    expect(moreError).toEqual({
      status: "ready",
      folderId: "root",
      items: [folderA, fileB],
      nextMarker: "m2",
      pageState: { status: "more-error" },
    });

    const unavailable = reduceRavenDriveFolderState(loading, {
      type: "load-unavailable",
      folderId: "root",
      reason: "Raven Drive can be added in settings.",
    });
    expect(unavailable).toEqual({
      status: "unavailable",
      folderId: "root",
      reason: "Raven Drive can be added in settings.",
    });
  });
});

describe("filterAndOrderDriveItems", () => {
  it("places folders before files and filters case-insensitively on name", () => {
    expect(filterAndOrderDriveItems([fileC, folderA, fileB], "")).toEqual([
      folderA,
      fileC,
      fileB,
    ]);
    expect(filterAndOrderDriveItems([fileC, folderA, fileB], "  bud ")).toEqual(
      [fileB],
    );
    expect(filterAndOrderDriveItems([fileC, folderA, fileB], "inv")).toEqual([
      folderA,
    ]);
  });
});

describe("formatting", () => {
  it("formats byte sizes and ISO dates cleanly", () => {
    expect(formatDriveFileSize(undefined)).toBeNull();
    expect(formatDriveFileSize(500)).toBe("500 B");
    expect(formatDriveFileSize(2048)).toBe("2 KB");
    expect(formatDriveFileSize(1.5 * 1024 * 1024)).toBe("1.5 MB");
    expect(formatDriveUpdatedDate(undefined, "en")).toBeNull();
    expect(formatDriveUpdatedDate("not-a-date", "en")).toBeNull();
    expect(formatDriveUpdatedDate("2026-12-03T12:00:00Z", "en")).toContain(
      "2026",
    );
  });
});

describe("fetchRavenDriveFolderPage", () => {
  const fetchMock = vi.fn();

  beforeEach(() => {
    vi.resetAllMocks();
    vi.stubGlobal("fetch", fetchMock);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("requests the folder page with the email account header and query params", async () => {
    fetchMock.mockResolvedValue(
      Response.json({
        folderId: "folder-a",
        items: [fileB],
        nextMarker: "next-1",
      }),
    );

    const page = await fetchRavenDriveFolderPage({
      emailAccountId: "account-1",
      folderId: "folder-a",
      marker: "cursor-1",
    });

    expect(page).toEqual({
      folderId: "folder-a",
      items: [fileB],
      nextMarker: "next-1",
    });
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe(
      "/api/user/raven-drive/files?folderId=folder-a&marker=cursor-1",
    );
    expect(new Headers(init.headers).get(EMAIL_ACCOUNT_HEADER)).toBe(
      "account-1",
    );
  });

  it("omits folderId when listing root", async () => {
    fetchMock.mockResolvedValue(
      Response.json({ folderId: "root", items: [], nextMarker: null }),
    );

    await fetchRavenDriveFolderPage({
      emailAccountId: "account-1",
      folderId: "root",
    });

    expect(fetchMock.mock.calls[0]![0]).toBe("/api/user/raven-drive/files");
  });

  it("throws RavenDriveError unavailable with the server reason on 403 or 503", async () => {
    fetchMock.mockResolvedValueOnce(
      Response.json(
        { error: "Raven Drive can be added in settings." },
        { status: 403 },
      ),
    );
    await expect(
      fetchRavenDriveFolderPage({
        emailAccountId: "account-1",
        folderId: "root",
      }),
    ).rejects.toMatchObject({
      name: "RavenDriveError",
      code: "unavailable",
      status: 403,
      serverMessage: "Raven Drive can be added in settings.",
    });

    fetchMock.mockResolvedValueOnce(
      Response.json(
        { error: "Raven Drive is not set up on this server." },
        { status: 503 },
      ),
    );
    await expect(
      fetchRavenDriveFolderPage({
        emailAccountId: "account-1",
        folderId: "root",
      }),
    ).rejects.toMatchObject({
      name: "RavenDriveError",
      code: "unavailable",
      status: 503,
      serverMessage: "Raven Drive is not set up on this server.",
    });
  });
});

describe("downloadRavenDriveFile", () => {
  const fetchMock = vi.fn();

  beforeEach(() => {
    vi.resetAllMocks();
    vi.stubGlobal("fetch", fetchMock);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("preserves server status reasons for 413, 403, 503, and 404", async () => {
    fetchMock.mockResolvedValueOnce(
      Response.json({ error: "Over 100 MB." }, { status: 413 }),
    );
    await expect(
      downloadRavenDriveFile({ emailAccountId: "acc-1", item: fileC }),
    ).rejects.toMatchObject({
      name: "RavenDriveError",
      code: "too_large",
      status: 413,
      serverMessage: "Over 100 MB.",
    });

    fetchMock.mockResolvedValueOnce(
      Response.json(
        { error: "Raven Drive can be added in settings." },
        { status: 403 },
      ),
    );
    await expect(
      downloadRavenDriveFile({ emailAccountId: "acc-1", item: fileC }),
    ).rejects.toMatchObject({
      name: "RavenDriveError",
      code: "unavailable",
      status: 403,
    });

    fetchMock.mockResolvedValueOnce(
      Response.json({ error: "Setting up." }, { status: 503 }),
    );
    await expect(
      downloadRavenDriveFile({ emailAccountId: "acc-1", item: fileC }),
    ).rejects.toMatchObject({
      name: "RavenDriveError",
      code: "unavailable",
      status: 503,
    });

    fetchMock.mockResolvedValueOnce(
      Response.json({ error: "Not found." }, { status: 404 }),
    );
    await expect(
      downloadRavenDriveFile({ emailAccountId: "acc-1", item: fileC }),
    ).rejects.toMatchObject({
      name: "RavenDriveError",
      code: "not_found",
      status: 404,
    });

    expect(new RavenDriveError("failed", "err")).toBeInstanceOf(Error);
  });

  it("refuses a file known to exceed the limit without calling fetch", async () => {
    await expect(
      downloadRavenDriveFile({
        emailAccountId: "acc-1",
        item: {
          id: "huge-1",
          name: "Movie.mp4",
          kind: "file",
          size: EMAIL_ATTACHMENT_LIMITS.maxFileBytes + 1,
        },
      }),
    ).rejects.toMatchObject({ name: "RavenDriveError", code: "too_large" });

    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("cancels the response stream without reading when Content-Length exceeds the limit", async () => {
    let pulled = 0;
    let cancelled = false;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulled += 1;
        if (pulled > 10) {
          controller.close();
          return;
        }
        controller.enqueue(new Uint8Array(1024));
      },
      cancel() {
        cancelled = true;
      },
    });
    fetchMock.mockResolvedValueOnce(
      new Response(stream, {
        status: 200,
        headers: {
          "Content-Type": "application/octet-stream",
          "Content-Length": String(EMAIL_ATTACHMENT_LIMITS.maxFileBytes + 1),
        },
      }),
    );

    await expect(
      downloadRavenDriveFile({
        emailAccountId: "acc-1",
        item: { id: "cl-1", name: "Big.bin", kind: "file" },
      }),
    ).rejects.toMatchObject({ name: "RavenDriveError", code: "too_large" });

    expect(cancelled).toBe(true);
    expect(pulled).toBeLessThanOrEqual(1);
  });

  it("stops reading and cancels the stream as soon as the body passes the limit", async () => {
    const chunkSize = 1024 * 1024;
    let chunksEmitted = 0;
    let cancelled = false;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        chunksEmitted += 1;
        if (chunksEmitted > 30) {
          controller.close();
          return;
        }
        controller.enqueue(new Uint8Array(chunkSize));
      },
      cancel() {
        cancelled = true;
      },
    });
    fetchMock.mockResolvedValueOnce(
      new Response(stream, {
        status: 200,
        headers: { "Content-Type": "application/octet-stream" },
      }),
    );

    await expect(
      downloadRavenDriveFile({
        emailAccountId: "acc-1",
        item: { id: "stream-1", name: "Lying.bin", kind: "file", size: 512 },
        maxBytes: 4 * chunkSize,
      }),
    ).rejects.toMatchObject({ name: "RavenDriveError", code: "too_large" });

    expect(cancelled).toBe(true);
    expect(chunksEmitted).toBeLessThanOrEqual(6);
  });
});

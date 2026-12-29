import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/utils/mcp/account-selection", () => ({
  resolveMcpEmailAccount: vi.fn(async ({ userId }: { userId: string }) =>
    userId === "user-b"
      ? { id: "ea-b", email: "bob@gashley.com", provider: "microsoft" }
      : { id: "ea1", email: "kristen@gashley.com", provider: "microsoft" },
  ),
}));
vi.mock("@/utils/mcp/email-tools", () => ({ mcpAccountSelectorShape: {} }));
vi.mock("@/utils/prisma");
vi.mock("@/utils/mcp/drive-link", () => ({
  assertDriveLinkActive: vi.fn(async () => undefined),
  checkDriveAccountMatch: vi.fn(async () => ({ ok: true })),
}));

import prisma from "@/utils/prisma";
import {
  DriveFileError,
  openDriveFile,
  readDriveFileForMcp,
} from "@/utils/mcp/drive-read";
import { MAX_READ_BYTES } from "@/utils/mcp/read-attachment";

const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() } as never;
const json = (data: unknown, status = 200) =>
  new Response(JSON.stringify(data), { status });

const DOWNLOAD_URL =
  "https://files.example/signed-secret/f1?Signature=topsecret";

function drive(
  meta: Record<string, unknown>,
  {
    fileText = "hello from drive",
    downloadResponse,
  }: {
    fileText?: string;
    downloadResponse?: () => Response | Promise<Response>;
  } = {},
) {
  const calls: { url: string; body: Record<string, unknown> }[] = [];
  const fetchFn = vi.fn(async (url: string, init?: RequestInit) => {
    if (url.startsWith("https://files.example/")) {
      return downloadResponse
        ? downloadResponse()
        : new Response(fileText, { status: 200 });
    }
    const body = JSON.parse(String(init?.body));
    calls.push({ url, body });
    if (url.endsWith("/v2/user/search"))
      return json({ items: [{ user_id: "u9", email: "kristen@gashley.com" }] });
    if (url.endsWith("/v2/drive/list")) {
      const driveId = body.owner === "u-bob" ? "drive-bob" : "mine";
      return json({ items: [{ drive_id: driveId }] });
    }
    if (url.endsWith("/v2/file/get")) {
      if (body.drive_id === "drive-bob" && body.file_id === "f1") {
        return json({ code: "NotFound.File", message: "not found" }, 404);
      }
      return json(meta);
    }
    if (url.endsWith("/v2/file/get_download_url"))
      return json({ url: DOWNLOAD_URL });
    return json({});
  }) as unknown as typeof fetch;
  return { calls, fetchFn };
}

function makeChunkedStream(totalBytes: number, chunkSize = 1024 * 1024) {
  let remaining = totalBytes;
  const fullChunk = new Uint8Array(chunkSize);
  let cancelled = false;
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (remaining <= 0) {
        controller.close();
        return;
      }
      const nextSize = Math.min(remaining, chunkSize);
      remaining -= nextSize;
      controller.enqueue(
        nextSize === chunkSize ? fullChunk : new Uint8Array(nextSize),
      );
    },
    cancel() {
      cancelled = true;
    },
  });
  return { stream, wasCancelled: () => cancelled };
}

const base = { userId: "u", logger };

describe("read_drive_file", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubEnv("PDS_DOMAIN_ID", "gfm");
    vi.stubEnv("PDS_ACCESS_KEY_ID", "kid");
    vi.stubEnv("PDS_ACCESS_KEY_SECRET", "secret");
    vi.stubEnv("PDS_API_KEY", "");
    vi.stubEnv("PDS_API_KEY_OWNER_EMAILS", "");
    vi.mocked(prisma.user.findUnique).mockImplementation((async ({
      where,
    }: {
      where: { id: string };
    }) => ({
      pdsUserId: where.id === "user-b" ? "u-bob" : "u9",
      ravenDriveEnabled: true,
    })) as never);
  });

  it("reads a text file from the caller's own drive", async () => {
    const { calls, fetchFn } = drive({
      name: "notes.txt",
      type: "file",
      size: 16,
      content_type: "text/plain",
    });
    const result = await readDriveFileForMcp({
      ...base,
      fetchFn,
      itemId: "f1",
    });
    expect(result.readable).toBe(true);
    expect(result.text).toContain("hello from drive");
    expect(result.file.name).toBe("notes.txt");
    for (const call of calls.filter((c) => c.url.includes("/v2/file/")))
      expect(call.body.drive_id).toBe("mine");
  });

  it("refuses folders, the top of the space and files over 100 MB", async () => {
    await expect(
      readDriveFileForMcp({
        ...base,
        fetchFn: drive({ name: "Legal", type: "folder" }).fetchFn,
        itemId: "f1",
      }),
    ).rejects.toThrow("folder");
    await expect(
      readDriveFileForMcp({
        ...base,
        fetchFn: drive({}).fetchFn,
        itemId: "root",
      }),
    ).rejects.toThrow("Pick a file");
    await expect(
      readDriveFileForMcp({
        ...base,
        fetchFn: drive({
          name: "big.bin",
          type: "file",
          size: 200 * 1024 * 1024,
        }).fetchFn,
        itemId: "f1",
      }),
    ).rejects.toThrow("100 MB");
  });

  it("rejects when actual streamed bytes exceed 100 MB despite missing or wrong metadata size", async () => {
    const { stream } = makeChunkedStream(MAX_READ_BYTES + 1);
    const { fetchFn } = drive(
      { name: "lie.txt", type: "file", size: 10, content_type: "text/plain" },
      { downloadResponse: () => new Response(stream, { status: 200 }) },
    );

    await expect(
      readDriveFileForMcp({ ...base, fetchFn, itemId: "f1" }),
    ).rejects.toThrow("100 MB");
  });

  it("reads a file in the recycle bin as before", async () => {
    for (const meta of [
      {
        name: "old.txt",
        type: "file",
        size: 16,
        content_type: "text/plain",
        trashed: true,
      },
      {
        name: "old.txt",
        type: "file",
        size: 16,
        content_type: "text/plain",
        status: "trashed",
      },
      {
        name: "old.txt",
        type: "file",
        size: 16,
        content_type: "text/plain",
        status: "recycled",
      },
    ]) {
      const { fetchFn } = drive(meta);
      const result = await readDriveFileForMcp({
        ...base,
        fetchFn,
        itemId: "f1",
      });
      expect(result.readable).toBe(true);
      expect(result.text).toContain("hello from drive");
    }
  });

  it("keeps the original PDS 404 error text for missing files", async () => {
    const { fetchFn } = drive({
      name: "private.pdf",
      type: "file",
      size: 16,
    });

    await expect(
      readDriveFileForMcp({ ...base, userId: "user-b", fetchFn, itemId: "f1" }),
    ).rejects.toThrow("Raven Drive refused the request (404 on /v2/file/get)");
  });
});

describe("openDriveFile", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubEnv("PDS_DOMAIN_ID", "gfm");
    vi.stubEnv("PDS_ACCESS_KEY_ID", "kid");
    vi.stubEnv("PDS_ACCESS_KEY_SECRET", "secret");
    vi.stubEnv("PDS_API_KEY", "");
    vi.stubEnv("PDS_API_KEY_OWNER_EMAILS", "");
    vi.mocked(prisma.user.findUnique).mockImplementation((async ({
      where,
    }: {
      where: { id: string };
    }) => ({
      pdsUserId: where.id === "user-b" ? "u-bob" : "u9",
      ravenDriveEnabled: true,
    })) as never);
  });

  it("streams a file up to exactly 100 MB", async () => {
    const { stream } = makeChunkedStream(MAX_READ_BYTES);
    const { fetchFn } = drive(
      {
        name: "exact.bin",
        type: "file",
        size: MAX_READ_BYTES,
        content_type: "application/octet-stream",
      },
      { downloadResponse: () => new Response(stream, { status: 200 }) },
    );

    const opened = await openDriveFile({ userId: "u", itemId: "f1", fetchFn });
    expect(opened.file).toMatchObject({
      id: "f1",
      name: "exact.bin",
      mimeType: "application/octet-stream",
    });

    const reader = opened.stream.getReader();
    let total = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
    }
    expect(total).toBe(MAX_READ_BYTES);
  });

  it("rejects 100 MB + 1 byte before download URL when metadata reports it", async () => {
    const { calls, fetchFn } = drive({
      name: "too-big.bin",
      type: "file",
      size: MAX_READ_BYTES + 1,
    });

    await expect(
      openDriveFile({ userId: "u", itemId: "f1", fetchFn }),
    ).rejects.toMatchObject({ name: "DriveFileError", code: "too_large" });
    expect(
      calls.some((call) => call.url.endsWith("/v2/file/get_download_url")),
    ).toBe(false);
  });

  it("rejects 100 MB + 1 byte from Content-Length when metadata size is missing", async () => {
    const { stream, wasCancelled } = makeChunkedStream(MAX_READ_BYTES + 1);
    const { fetchFn } = drive(
      { name: "no-size.bin", type: "file" },
      {
        downloadResponse: () =>
          new Response(stream, {
            status: 200,
            headers: { "Content-Length": String(MAX_READ_BYTES + 1) },
          }),
      },
    );

    await expect(
      openDriveFile({ userId: "u", itemId: "f1", fetchFn }),
    ).rejects.toMatchObject({ name: "DriveFileError", code: "too_large" });
    expect(wasCancelled()).toBe(true);
  });

  it("aborts streaming at 100 MB + 1 byte when both metadata and Content-Length are wrong", async () => {
    const { stream } = makeChunkedStream(MAX_READ_BYTES + 1);
    const { fetchFn } = drive(
      { name: "lying.bin", type: "file", size: 5 },
      {
        downloadResponse: () =>
          new Response(stream, {
            status: 200,
            headers: { "Content-Length": "5" },
          }),
      },
    );

    const opened = await openDriveFile({ userId: "u", itemId: "f1", fetchFn });
    const reader = opened.stream.getReader();
    let total = 0;
    let caught: unknown;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value.byteLength;
      }
    } catch (error) {
      caught = error;
    }

    expect(total).toBeLessThanOrEqual(MAX_READ_BYTES);
    expect(caught).toBeInstanceOf(DriveFileError);
    expect((caught as DriveFileError).code).toBe("too_large");

    // A stream with more chunks remaining is cancelled as soon as 100 MB is exceeded.
    const oversized = makeChunkedStream(MAX_READ_BYTES + 5 * 1024 * 1024);
    const oversizedFetch = drive(
      { name: "huge.bin", type: "file", size: 5 },
      {
        downloadResponse: () => new Response(oversized.stream, { status: 200 }),
      },
    ).fetchFn;
    const openedOversized = await openDriveFile({
      userId: "u",
      itemId: "f1",
      fetchFn: oversizedFetch,
    });
    const r2 = openedOversized.stream.getReader();
    let caught2: unknown;
    try {
      for (;;) {
        const { done } = await r2.read();
        if (done) break;
      }
    } catch (error) {
      caught2 = error;
    }
    expect(caught2).toBeInstanceOf(DriveFileError);
    expect(oversized.wasCancelled()).toBe(true);
  });

  it("pins each person to their own pdsUserId drive so one cannot fetch another's file", async () => {
    const { calls, fetchFn } = drive({
      name: "private.pdf",
      type: "file",
      size: 16,
      content_type: "application/pdf",
    });

    await expect(
      openDriveFile({ userId: "user-b", itemId: "f1", fetchFn }),
    ).rejects.toMatchObject({ status: 404 });

    const driveList = calls.find((c) => c.url.endsWith("/v2/drive/list"));
    const fileGet = calls.find((c) => c.url.endsWith("/v2/file/get"));
    expect(driveList?.body.owner).toBe("u-bob");
    expect(fileGet?.body.drive_id).toBe("drive-bob");
  });

  it("only refuses trashed files when excludeTrashed is enabled", async () => {
    const meta = {
      name: "binned.txt",
      type: "file",
      size: 16,
      content_type: "text/plain",
      trashed: true,
    };
    const allowed = await openDriveFile({
      userId: "u",
      itemId: "f1",
      fetchFn: drive(meta).fetchFn,
    });
    expect(allowed.file.name).toBe("binned.txt");

    await expect(
      openDriveFile({
        userId: "u",
        itemId: "f1",
        excludeTrashed: true,
        fetchFn: drive(meta).fetchFn,
      }),
    ).rejects.toMatchObject({ name: "DriveFileError", code: "not_found" });
  });

  it("never includes the download URL in errors when upstream fetch rejects", async () => {
    const { fetchFn } = drive(
      { name: "secret.pdf", type: "file", size: 16 },
      {
        downloadResponse: () =>
          Promise.reject(new TypeError(`fetch failed for ${DOWNLOAD_URL}`)),
      },
    );

    try {
      await openDriveFile({ userId: "u", itemId: "f1", fetchFn });
      expect.unreachable();
    } catch (error) {
      expect(error).toBeInstanceOf(DriveFileError);
      expect((error as Error).message).not.toContain(DOWNLOAD_URL);
      expect((error as Error).message).not.toContain("files.example");
    }
  });
});

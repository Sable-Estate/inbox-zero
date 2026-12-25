import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EMAIL_ACCOUNT_HEADER } from "@/utils/config";
import prisma from "@/utils/__mocks__/prisma";
import { EMAIL_ATTACHMENT_LIMITS } from "@inboxzero/email-editor/core";
import { GET } from "./route";

const authMock = vi.hoisted(() => vi.fn());
const getEmailAccountMock = vi.hoisted(() => vi.fn());

vi.mock("@/utils/auth", () => ({ auth: authMock }));
vi.mock("@/utils/redis/account-validation", () => ({
  getEmailAccount: getEmailAccountMock,
}));
vi.mock("@/utils/prisma");

const PDS_ENDPOINT = "https://secret-pds.internal.example";
const DOWNLOAD_URL =
  "https://oss-private.internal.example/bucket/file-1?OSSAccessKeyId=secret&Signature=abc";
const ACCOUNT_ID = "account-alice";

type PdsCallRecord = { url: string; body: Record<string, unknown> };

function stubDriveDownload({
  meta = {
    name: "report.pdf",
    type: "file",
    size: 11,
    content_type: "application/pdf",
  },
  fileGetResponse,
  downloadResponse,
}: {
  meta?: Record<string, unknown>;
  fileGetResponse?: (
    body: Record<string, unknown>,
  ) => Response | Promise<Response>;
  downloadResponse?: () => Response | Promise<Response>;
} = {}) {
  const calls: PdsCallRecord[] = [];
  const fetchFn = vi.fn(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url === DOWNLOAD_URL) {
        return downloadResponse
          ? downloadResponse()
          : new Response("hello world", { status: 200 });
      }
      const body = init?.body ? JSON.parse(String(init.body)) : {};
      calls.push({ url, body });

      if (url.endsWith("/v2/drive/list")) {
        const driveId = body.owner === "pds-bob" ? "drive-bob" : "drive-alice";
        return Response.json({ items: [{ drive_id: driveId }] });
      }
      if (url.endsWith("/v2/file/get")) {
        if (fileGetResponse) return fileGetResponse(body);
        return Response.json(meta);
      }
      if (url.endsWith("/v2/file/get_download_url")) {
        return Response.json({ url: DOWNLOAD_URL });
      }
      return Response.json({});
    },
  ) as unknown as typeof fetch;

  vi.stubGlobal("fetch", fetchFn);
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

async function countBytes(response: Response) {
  const reader = response.body!.getReader();
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return total;
    total += value.byteLength;
  }
}

function downloadRequest(
  fileId: string,
  query = "",
  emailAccountId: string | null = ACCOUNT_ID,
) {
  const headers: Record<string, string> = {
    cookie: "better-auth.session_token=session",
  };
  if (emailAccountId) headers[EMAIL_ACCOUNT_HEADER] = emailAccountId;
  return GET(
    new NextRequest(
      `http://127.0.0.1/api/user/raven-drive/files/${encodeURIComponent(fileId)}${query ? `?${query}` : ""}`,
      { headers },
    ),
    { params: Promise.resolve({ fileId }) },
  );
}

describe("GET /api/user/raven-drive/files/[fileId]", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubEnv("PDS_DOMAIN_ID", "gfm");
    vi.stubEnv("PDS_ENDPOINT", PDS_ENDPOINT);
    vi.stubEnv("PDS_ACCESS_KEY_ID", "kid");
    vi.stubEnv("PDS_ACCESS_KEY_SECRET", "secret");
    vi.stubEnv("PDS_API_KEY", "");
    vi.stubEnv("PDS_API_KEY_OWNER_EMAILS", "");

    authMock.mockResolvedValue({ user: { id: "user-alice" } });
    getEmailAccountMock.mockResolvedValue("alice@example.com");
    prisma.emailAccount.findFirst.mockImplementation((async ({
      where,
    }: {
      where?: { id?: string; userId?: string };
    }) => {
      if (where?.userId === "user-bob" && where?.id === "account-bob") {
        return {
          id: "account-bob",
          email: "bob@example.com",
          name: "Bob",
          account: { provider: "google" },
        };
      }
      if (where?.userId === "user-alice" && where?.id === ACCOUNT_ID) {
        return {
          id: ACCOUNT_ID,
          email: "alice@example.com",
          name: "Alice",
          account: { provider: "google" },
        };
      }
      return null;
    }) as never);
    prisma.user.findUnique.mockImplementation((async ({
      where,
    }: {
      where: { id: string };
    }) => ({
      pdsUserId: where.id === "user-bob" ? "pds-bob" : "pds-alice",
      ravenDriveEnabled: true,
      driveLinkEndedAt: null,
      scimAccessDisabled: false,
    })) as never);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it("returns 401 when signed out", async () => {
    authMock.mockResolvedValue(null);
    const { calls } = stubDriveDownload();

    const response = await downloadRequest("file-1");
    expect(response.status).toBe(401);
    expect(calls).toHaveLength(0);
  });

  it("streams a file as an attachment with nosniff and never exposes the drive download URL", async () => {
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    stubDriveDownload();

    const response = await downloadRequest("file-1");
    expect(response.status).toBe(200);
    expect(response.headers.get("Content-Type")).toBe("application/pdf");
    expect(response.headers.get("X-Content-Type-Options")).toBe("nosniff");
    expect(response.headers.get("Cache-Control")).toBe("private, no-store");
    expect(response.headers.get("Content-Disposition")).toContain(
      "attachment;",
    );
    expect(response.headers.get("Content-Disposition")).toContain("report.pdf");
    expect(response.headers.get("Location")).toBeNull();

    const text = await response.text();
    expect(text).toBe("hello world");

    const serializedHeaders = JSON.stringify([...response.headers.entries()]);
    const allLogs = [
      ...logSpy.mock.calls,
      ...warnSpy.mock.calls,
      ...errorSpy.mock.calls,
    ]
      .flat()
      .map(String)
      .join("\n");
    expect(serializedHeaders).not.toContain(DOWNLOAD_URL);
    expect(serializedHeaders).not.toContain(PDS_ENDPOINT);
    expect(allLogs).not.toContain(DOWNLOAD_URL);
    expect(allLogs).not.toContain(PDS_ENDPOINT);
  });

  it("safely encodes file names with quotes, line breaks, and umlauts in Content-Disposition", async () => {
    stubDriveDownload({
      meta: {
        name: 'Rechnung "März"\r\nÜbersicht (Öko).pdf',
        type: "file",
        size: 11,
        content_type: "application/pdf",
      },
    });

    const response = await downloadRequest("file-1");
    expect(response.status).toBe(200);
    const disposition = response.headers.get("Content-Disposition") ?? "";
    expect(disposition).not.toMatch(/[\r\n]/);
    expect(disposition).toMatch(
      /^attachment; filename="[^"\\]+"; filename\*=UTF-8''/,
    );
    const encodedPart = disposition.split("filename*=UTF-8''")[1] ?? "";
    expect(decodeURIComponent(encodedPart)).toBe(
      'Rechnung "März" Übersicht (Öko).pdf',
    );
  });

  it("returns the exact same not-found response with no name for a folder and for another person's file", async () => {
    stubDriveDownload({
      fileGetResponse: (body) => {
        if (body.file_id === "folder-secret") {
          return Response.json({
            file_id: "folder-secret",
            name: "Board Minutes",
            type: "folder",
          });
        }
        return Response.json(
          {
            code: "NotFound.File",
            message: "File Payroll.xlsx not found in drive-alice",
          },
          { status: 404 },
        );
      },
    });

    const folderResponse = await downloadRequest("folder-secret");
    const rootResponse = await downloadRequest("root");
    const otherDriveResponse = await downloadRequest("bobs-file");

    expect(folderResponse.status).toBe(404);
    expect(rootResponse.status).toBe(404);
    expect(otherDriveResponse.status).toBe(404);

    const folderBody = await folderResponse.json();
    const rootBody = await rootResponse.json();
    const otherDriveBody = await otherDriveResponse.json();

    expect(folderBody).toEqual(otherDriveBody);
    expect(rootBody).toEqual(otherDriveBody);
    expect(folderBody).toEqual({ error: "Not found." });
    expect(JSON.stringify(folderBody)).not.toContain("Board Minutes");
    expect(JSON.stringify(otherDriveBody)).not.toContain("Payroll.xlsx");
  });

  it("refuses files in the recycle bin with the same 404 Not found response and no name", async () => {
    for (const meta of [
      {
        name: "Deleted Payroll.xlsx",
        type: "file",
        size: 11,
        content_type: "application/pdf",
        trashed: true,
      },
      {
        name: "Deleted Payroll.xlsx",
        type: "file",
        size: 11,
        content_type: "application/pdf",
        status: "trashed",
      },
      {
        name: "Deleted Payroll.xlsx",
        type: "file",
        size: 11,
        content_type: "application/pdf",
        status: "recycled",
      },
    ]) {
      stubDriveDownload({ meta });
      const response = await downloadRequest("trashed-1");
      expect(response.status).toBe(404);
      const body = await response.json();
      expect(body).toEqual({ error: "Not found." });
      expect(JSON.stringify(body)).not.toContain("Deleted Payroll.xlsx");
    }
  });

  it("ignores spaceId and userId in the query string", async () => {
    const { calls } = stubDriveDownload();

    const response = await downloadRequest(
      "file-1",
      "spaceId=team-1&userId=user-bob&driveId=drive-bob",
    );
    expect(response.status).toBe(200);

    const driveList = calls.find((c) => c.url.endsWith("/v2/drive/list"));
    const fileGet = calls.find((c) => c.url.endsWith("/v2/file/get"));
    expect(driveList?.body.owner).toBe("pds-alice");
    expect(fileGet?.body.drive_id).toBe("drive-alice");
  });

  it("streams a file of exactly the email limit and refuses one byte more", async () => {
    const limit = EMAIL_ATTACHMENT_LIMITS.maxFileBytes;
    const exact = makeChunkedStream(limit);
    stubDriveDownload({
      meta: { name: "exact.bin", type: "file", size: limit },
      downloadResponse: () => new Response(exact.stream, { status: 200 }),
    });
    const okResponse = await downloadRequest("file-exact");
    expect(okResponse.status).toBe(200);
    expect(await countBytes(okResponse)).toBe(limit);

    stubDriveDownload({
      meta: { name: "over.bin", type: "file", size: limit + 1 },
    });
    expect((await downloadRequest("file-over-meta")).status).toBe(413);
  });

  it("answers 413 for a 90 MB file without a size in the list when the drive names a Content-Length, and streams nothing", async () => {
    const big = makeChunkedStream(90 * 1024 * 1024);
    stubDriveDownload({
      meta: { name: "big.bin", type: "file" },
      downloadResponse: () =>
        new Response(big.stream, {
          status: 200,
          headers: { "Content-Length": String(90 * 1024 * 1024) },
        }),
    });
    const response = await downloadRequest("file-big");
    expect(response.status).toBe(413);
    expect(big.wasCancelled()).toBe(true);
  });

  it("breaks the stream off after the email limit when there is no size and no Content-Length", async () => {
    const limit = EMAIL_ATTACHMENT_LIMITS.maxFileBytes;
    const body = makeChunkedStream(limit + 5 * 1024 * 1024);
    stubDriveDownload({
      meta: { name: "unknown.bin", type: "file" },
      downloadResponse: () => new Response(body.stream, { status: 200 }),
    });
    const response = await downloadRequest("file-unknown");
    let received = 0;
    let failed = false;
    try {
      received = await countBytes(response);
    } catch {
      failed = true;
    }
    expect(failed).toBe(true);
    expect(received).toBeLessThanOrEqual(limit);
  });

  it("refuses with zero drive calls when drive is off, not linked, link ended, or server has no drive", async () => {
    const { calls } = stubDriveDownload();

    prisma.user.findUnique.mockResolvedValue({
      pdsUserId: "pds-alice",
      ravenDriveEnabled: false,
      driveLinkEndedAt: null,
      scimAccessDisabled: false,
    } as never);
    expect((await downloadRequest("file-1")).status).toBe(403);

    prisma.user.findUnique.mockResolvedValue({
      pdsUserId: "pds-alice",
      ravenDriveEnabled: true,
      driveLinkEndedAt: new Date("2026-12-01T00:00:00Z"),
      scimAccessDisabled: false,
    } as never);
    expect((await downloadRequest("file-1")).status).toBe(403);

    prisma.user.findUnique.mockResolvedValue({
      pdsUserId: null,
      ravenDriveEnabled: true,
      driveLinkEndedAt: null,
      scimAccessDisabled: false,
    } as never);
    expect((await downloadRequest("file-1")).status).toBe(503);

    vi.stubEnv("PDS_DOMAIN_ID", "");
    prisma.user.findUnique.mockResolvedValue({
      pdsUserId: "pds-alice",
      ravenDriveEnabled: true,
      driveLinkEndedAt: null,
      scimAccessDisabled: false,
    } as never);
    expect((await downloadRequest("file-1")).status).toBe(503);

    expect(calls).toHaveLength(0);
  });

  it("never leaks the drive endpoint or download URL in answers or logs on upstream failure", async () => {
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    stubDriveDownload({
      downloadResponse: () =>
        Promise.reject(new TypeError(`network error fetching ${DOWNLOAD_URL}`)),
    });

    const response = await downloadRequest("file-1");
    expect(response.status).toBe(502);
    const bodyText = await response.text();
    const allLogs = [
      ...logSpy.mock.calls,
      ...warnSpy.mock.calls,
      ...errorSpy.mock.calls,
    ]
      .flat()
      .map(String)
      .join("\n");

    expect(bodyText).not.toContain(DOWNLOAD_URL);
    expect(bodyText).not.toContain(PDS_ENDPOINT);
    expect(allLogs).not.toContain(DOWNLOAD_URL);
    expect(allLogs).not.toContain(PDS_ENDPOINT);
  });
});

import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EMAIL_ACCOUNT_HEADER } from "@/utils/config";
import prisma from "@/utils/__mocks__/prisma";
import { GET as listVersions } from "./route";
import { GET as openVersion } from "./[versionId]/route";
import { POST as restoreVersion } from "./[versionId]/restore/route";

const authMock = vi.hoisted(() => vi.fn());
const getEmailAccountMock = vi.hoisted(() => vi.fn());

vi.mock("@/utils/auth", () => ({ auth: authMock }));
vi.mock("@/utils/redis/account-validation", () => ({
  getEmailAccount: getEmailAccountMock,
}));
vi.mock("@/utils/prisma");
vi.mock("@/utils/redis", async () => {
  const { createMemoryRedis } = await import("@/utils/__mocks__/memory-redis");
  return { redis: createMemoryRedis() };
});

const PDS_ENDPOINT = "https://secret-pds.internal.example";
const DOWNLOAD_URL = "https://oss-private.internal.example/b/f?Signature=abc";
const ACCOUNT_ID = "account-alice";

const revisions = [
  { revision_id: "r2", size: 20, is_latest_version: true },
  { revision_id: "r1", size: 10 },
];

function stubDrive() {
  const calls: string[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === DOWNLOAD_URL) return new Response("old", { status: 200 });
      const body = init?.body ? JSON.parse(String(init.body)) : {};
      calls.push(url.slice(url.indexOf("/v2/")));
      if (url.endsWith("/v2/drive/list"))
        return Response.json({ items: [{ drive_id: "drive-alice" }] });
      if (url.endsWith("/v2/file/get"))
        return body.file_id === "file-1"
          ? Response.json({
              name: "a.txt",
              type: "file",
              content_type: "text/plain",
            })
          : Response.json({ code: "NotFound.File" }, { status: 404 });
      if (url.endsWith("/v2/file/list_revision"))
        return Response.json({ items: revisions });
      if (url.endsWith("/v2/file/get_revision"))
        return Response.json({ download_url: DOWNLOAD_URL });
      return Response.json({});
    }) as unknown as typeof fetch,
  );
  return calls;
}

function request(path: string, method = "GET", query = "") {
  return new NextRequest(
    `http://127.0.0.1/api/user/raven-drive/files/${path}${query ? `?${query}` : ""}`,
    {
      method,
      headers: {
        cookie: "better-auth.session_token=session",
        [EMAIL_ACCOUNT_HEADER]: ACCOUNT_ID,
      },
    },
  );
}

const list = (fileId: string, query = "") =>
  listVersions(request(`${fileId}/versions`, "GET", query), {
    params: Promise.resolve({ fileId }),
  });
const open = (fileId: string, versionId: string) =>
  openVersion(request(`${fileId}/versions/${versionId}`), {
    params: Promise.resolve({ fileId, versionId }),
  });
const restore = (fileId: string, versionId: string) =>
  restoreVersion(request(`${fileId}/versions/${versionId}/restore`, "POST"), {
    params: Promise.resolve({ fileId, versionId }),
  });

describe("raven drive version routes", () => {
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
    prisma.emailAccount.findFirst.mockResolvedValue({
      id: ACCOUNT_ID,
      email: "alice@example.com",
      name: "Alice",
      account: { provider: "google" },
    } as never);
    prisma.user.findUnique.mockResolvedValue({
      pdsUserId: "pds-alice",
      ravenDriveEnabled: true,
      driveLinkEndedAt: null,
      scimAccessDisabled: false,
    } as never);
    prisma.user.findMany.mockResolvedValue([] as never);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  it("answers 401 when signed out, without calling the drive", async () => {
    authMock.mockResolvedValue(null);
    const calls = stubDrive();
    expect((await list("file-1")).status).toBe(401);
    expect((await restore("file-1", "r1")).status).toBe(401);
    expect(calls).toHaveLength(0);
  });

  it("lists versions", async () => {
    stubDrive();
    const response = await list("file-1");
    expect(response.status).toBe(200);
    const json = await response.json();
    expect(json.versions.map((v: { id: string }) => v.id)).toEqual([
      "r2",
      "r1",
    ]);
  });

  it("gives a missing file, and a version of another file, the same 404", async () => {
    stubDrive();
    const missing = await list("nope");
    const other = await open("file-1", "r-of-another-file");
    const restoreOther = await restore("file-1", "r-of-another-file");
    for (const response of [missing, other, restoreOther]) {
      expect(response.status).toBe(404);
      expect(await response.json()).toEqual({ error: "Not found." });
    }
  });

  it("answers 404 like a missing file to a removed member of a team space", async () => {
    const calls = stubDrive();
    prisma.orgTeamMember.findMany.mockResolvedValue([] as never);
    const query = "spaceId=team-drive-1";
    const answers = [
      await listVersions(request("file-1/versions", "GET", query), {
        params: Promise.resolve({ fileId: "file-1" }),
      }),
      await openVersion(request("file-1/versions/r1", "GET", query), {
        params: Promise.resolve({ fileId: "file-1", versionId: "r1" }),
      }),
      await restoreVersion(
        request("file-1/versions/r1/restore", "POST", query),
        { params: Promise.resolve({ fileId: "file-1", versionId: "r1" }) },
      ),
    ];
    for (const response of answers) {
      expect(response.status).toBe(404);
      expect(await response.json()).toEqual({ error: "Not found." });
    }
    expect(calls.some((c) => c.includes("team-drive-1"))).toBe(false);
  });

  it("answers off and not set up like the file route", async () => {
    stubDrive();
    prisma.user.findUnique.mockResolvedValue({
      pdsUserId: "pds-alice",
      ravenDriveEnabled: false,
    } as never);
    const off = await list("file-1");
    expect(off.status).toBe(403);
    prisma.user.findUnique.mockResolvedValue({
      pdsUserId: null,
      _count: { emailAccounts: 1 },
      ravenDriveEnabled: true,
      driveLinkEndedAt: null,
      scimAccessDisabled: false,
    } as never);
    const notSetUp = await restore("file-1", "r1");
    expect(notSetUp.status).toBe(503);
  });

  it("streams an older version without the drive address", async () => {
    stubDrive();
    const response = await open("file-1", "r1");
    expect(response.status).toBe(200);
    expect(await response.text()).toBe("old");
    expect(JSON.stringify([...response.headers])).not.toContain("oss-private");
  });

  it("restores and answers which version is current", async () => {
    stubDrive();
    const response = await restore("file-1", "r1");
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ restored: true });
  });
});

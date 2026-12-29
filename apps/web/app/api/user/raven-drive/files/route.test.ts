import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EMAIL_ACCOUNT_HEADER } from "@/utils/config";
import prisma from "@/utils/__mocks__/prisma";
import { DRIVE_NOT_LINKED_MESSAGE } from "@/utils/mcp/drive-access";
import { GET } from "./route";

const authMock = vi.hoisted(() => vi.fn());
const getEmailAccountMock = vi.hoisted(() => vi.fn());

vi.mock("@/utils/auth", () => ({ auth: authMock }));
vi.mock("@/utils/redis/account-validation", () => ({
  getEmailAccount: getEmailAccountMock,
}));
vi.mock("@/utils/prisma");

const PDS_ENDPOINT = "https://secret-pds.internal.example";
const ACCOUNT_ID = "account-alice";

type PdsCallRecord = { url: string; body: Record<string, unknown> };

function stubDriveFetch(
  overrides: {
    listResponse?: (
      body: Record<string, unknown>,
    ) => Response | Promise<Response>;
    driveList?: (owner: unknown) => string[];
  } = {},
) {
  const calls: PdsCallRecord[] = [];
  const fetchFn = vi.fn(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      const body = init?.body ? JSON.parse(String(init.body)) : {};
      calls.push({ url, body });

      if (url.endsWith("/v2/drive/list")) {
        const ids = overrides.driveList
          ? overrides.driveList(body.owner)
          : [body.owner === "pds-bob" ? "drive-bob" : "drive-alice"];
        return Response.json({
          items: ids.map((drive_id) => ({ drive_id, owner_type: "user" })),
        });
      }
      if (url.endsWith("/v2/drive/list_my_drives")) {
        return Response.json({
          items: [{ drive_id: "drive-shared", drive_type: "normal" }],
        });
      }
      if (url.endsWith("/v2/file/list")) {
        if (overrides.listResponse) return overrides.listResponse(body);
        return Response.json({
          items: [
            {
              file_id: "folder-1",
              name: "Invoices",
              type: "folder",
              parent_file_id: "root",
              updated_at: "2026-12-01T10:00:00Z",
            },
            {
              file_id: "file-1",
              name: "report.pdf",
              type: "file",
              size: 4096,
              parent_file_id: "root",
              updated_at: "2026-12-02T12:30:00Z",
            },
          ],
          next_marker: "page-2",
        });
      }
      return Response.json({});
    },
  ) as unknown as typeof fetch;

  vi.stubGlobal("fetch", fetchFn);
  return { calls, fetchFn };
}

function listRequest(query = "", emailAccountId: string | null = ACCOUNT_ID) {
  const headers: Record<string, string> = {
    cookie: "better-auth.session_token=session",
  };
  if (emailAccountId) headers[EMAIL_ACCOUNT_HEADER] = emailAccountId;
  return GET(
    new NextRequest(
      `http://127.0.0.1/api/user/raven-drive/files${query ? `?${query}` : ""}`,
      { headers },
    ),
    { params: Promise.resolve({}) },
  );
}

describe("GET /api/user/raven-drive/files", () => {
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
    const { calls } = stubDriveFetch();

    const response = await listRequest();
    expect(response.status).toBe(401);
    expect(calls).toHaveLength(0);
  });

  it("returns 403 when email account is not owned by the signed-in user", async () => {
    getEmailAccountMock.mockResolvedValue(null);
    const { calls } = stubDriveFetch();

    const response = await listRequest();
    expect(response.status).toBe(403);
    expect(calls).toHaveLength(0);
  });

  it("lists one folder with id, name, kind, size, updatedAt, and nextMarker", async () => {
    const { calls } = stubDriveFetch();

    const response = await listRequest("folderId=sub-1&marker=cur-1");
    expect(response.status).toBe(200);
    expect(response.headers.get("Cache-Control")).toBe("private, no-store");
    await expect(response.json()).resolves.toEqual({
      folderId: "sub-1",
      items: [
        {
          id: "folder-1",
          name: "Invoices",
          kind: "folder",
          parentId: "root",
          updatedAt: "2026-12-01T10:00:00Z",
        },
        {
          id: "file-1",
          name: "report.pdf",
          kind: "file",
          parentId: "root",
          size: 4096,
          updatedAt: "2026-12-02T12:30:00Z",
        },
      ],
      nextMarker: "page-2",
      path: [{ id: "sub-1", name: "Folder" }],
    });

    const listCall = calls.find((c) => c.url.endsWith("/v2/file/list"));
    expect(listCall?.body).toMatchObject({
      drive_id: "drive-alice",
      parent_file_id: "sub-1",
      marker: "cur-1",
    });
  });

  it("lists an authorized team space and ignores attempted user or drive overrides", async () => {
    prisma.orgTeamMember.findMany.mockResolvedValue([
      {
        team: {
          id: "team-row",
          organizationId: "org-one",
          name: "Team",
          pdsDriveId: "team-space-99",
          quotaBytes: BigInt(100),
        },
      },
    ] as never);
    const { calls } = stubDriveFetch();
    const response = await listRequest(
      "spaceId=team-space-99&userId=user-bob&driveId=drive-bob&emailAddress=bob@example.com",
    );
    expect(response.status).toBe(200);
    expect(
      calls.find((c) => c.url.endsWith("/v2/file/list"))?.body,
    ).toMatchObject({ drive_id: "team-space-99", parent_file_id: "root" });
    expect(calls.some((c) => c.url.endsWith("/v2/drive/list"))).toBe(false);
  });

  it("returns 404 with no name when the requested folder belongs to someone else's drive", async () => {
    stubDriveFetch({
      listResponse: () =>
        Response.json(
          {
            code: "NotFound.FileId",
            message: "Folder SecretBoardDeck not found in drive-alice",
          },
          { status: 404 },
        ),
    });

    const response = await listRequest("folderId=bobs-secret-folder");
    expect(response.status).toBe(404);
    const body = await response.json();
    expect(body).toEqual({ error: "Not found." });
    expect(JSON.stringify(body)).not.toContain("SecretBoardDeck");
    expect(JSON.stringify(body)).not.toContain(PDS_ENDPOINT);
  });

  it("isolates each person to their own pdsUserId drive", async () => {
    const { calls } = stubDriveFetch();

    authMock.mockResolvedValue({ user: { id: "user-bob" } });
    getEmailAccountMock.mockResolvedValue("bob@example.com");

    const response = await listRequest("", "account-bob");
    expect(response.status).toBe(200);

    const driveList = calls.find((c) => c.url.endsWith("/v2/drive/list"));
    const fileList = calls.find((c) => c.url.endsWith("/v2/file/list"));
    expect(driveList?.body.owner).toBe("pds-bob");
    expect(fileList?.body.drive_id).toBe("drive-bob");
  });

  it("refuses with zero drive calls when drive is off, not linked, link ended, or server has no drive", async () => {
    const { calls } = stubDriveFetch();

    // Drive off
    prisma.user.findUnique.mockResolvedValue({
      pdsUserId: "pds-alice",
      ravenDriveEnabled: false,
      driveLinkEndedAt: null,
      scimAccessDisabled: false,
    } as never);
    expect((await listRequest()).status).toBe(403);

    // Drive link ended
    prisma.user.findUnique.mockResolvedValue({
      pdsUserId: "pds-alice",
      ravenDriveEnabled: true,
      driveLinkEndedAt: new Date("2026-12-01T00:00:00Z"),
      scimAccessDisabled: false,
    } as never);
    expect((await listRequest()).status).toBe(403);

    // Not linked (no pdsUserId)
    prisma.user.findUnique.mockResolvedValue({
      pdsUserId: null,
      _count: { emailAccounts: 1 },
      ravenDriveEnabled: true,
      driveLinkEndedAt: null,
      driveProvisioningAttemptedAt: new Date(),
      scimAccessDisabled: false,
    } as never);
    const notLinked = await listRequest();
    expect(notLinked.status).toBe(503);
    expect(await notLinked.json()).toEqual({
      error: DRIVE_NOT_LINKED_MESSAGE,
    });

    // Server without a drive
    vi.stubEnv("PDS_DOMAIN_ID", "");
    prisma.user.findUnique.mockResolvedValue({
      pdsUserId: "pds-alice",
      ravenDriveEnabled: true,
      driveLinkEndedAt: null,
      scimAccessDisabled: false,
    } as never);
    expect((await listRequest()).status).toBe(503);

    expect(calls).toHaveLength(0);
    expect(prisma.user.update).not.toHaveBeenCalled();
  });

  it("keeps the shared-key drive working for named owner mailboxes", async () => {
    vi.stubEnv("PDS_API_KEY", "shared-key");
    vi.stubEnv("PDS_ACCESS_KEY_ID", "");
    vi.stubEnv("PDS_ACCESS_KEY_SECRET", "");
    vi.stubEnv("PDS_API_KEY_OWNER_EMAILS", "alice@example.com");
    prisma.user.findUnique.mockResolvedValue({
      pdsUserId: null,
      _count: { emailAccounts: 1 },
      ravenDriveEnabled: true,
      driveLinkEndedAt: null,
      scimAccessDisabled: false,
    } as never);
    const { calls } = stubDriveFetch();

    const response = await listRequest();
    expect(response.status).toBe(200);
    expect(
      calls.find((c) => c.url.endsWith("/v2/file/list"))?.body.drive_id,
    ).toBe("drive-shared");
  });

  it("never exposes the drive endpoint in answers or logs on failure", async () => {
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    stubDriveFetch({
      listResponse: () =>
        Promise.reject(
          new TypeError(`connect failed to ${PDS_ENDPOINT}/v2/file/list`),
        ),
    });

    const response = await listRequest();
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

    expect(bodyText).not.toContain(PDS_ENDPOINT);
    expect(JSON.stringify([...response.headers.entries()])).not.toContain(
      PDS_ENDPOINT,
    );
    expect(allLogs).not.toContain(PDS_ENDPOINT);
  });
});

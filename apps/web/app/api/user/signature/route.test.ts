import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EMAIL_ACCOUNT_HEADER } from "@/utils/config";
import prisma from "@/utils/__mocks__/prisma";
import { GET } from "./route";

const authMock = vi.hoisted(() => vi.fn());
const getEmailAccountMock = vi.hoisted(() => vi.fn());
const getComposeSignatureMock = vi.hoisted(() => vi.fn());

vi.mock("@/utils/auth", () => ({ auth: authMock }));
vi.mock("@/utils/redis/account-validation", () => ({
  getEmailAccount: getEmailAccountMock,
}));
vi.mock("@/utils/email/compose-signature", () => ({
  getComposeSignature: getComposeSignatureMock,
}));
vi.mock("@/utils/prisma");

function requestSignature() {
  return GET(
    new NextRequest("http://127.0.0.1/api/user/signature", {
      headers: {
        cookie: "better-auth.session_token=session",
        [EMAIL_ACCOUNT_HEADER]: "account-1",
      },
    }),
    { params: Promise.resolve({}) },
  );
}

describe("GET /api/user/signature", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubEnv("PDS_DOMAIN_ID", "gfm");
    vi.stubEnv("PDS_ACCESS_KEY_ID", "kid");
    vi.stubEnv("PDS_ACCESS_KEY_SECRET", "secret");
    vi.stubEnv("PDS_API_KEY", "");
    vi.stubEnv("PDS_API_KEY_OWNER_EMAILS", "");

    authMock.mockResolvedValue({ user: { id: "user-1" } });
    getEmailAccountMock.mockResolvedValue("alice@example.com");
    getComposeSignatureMock.mockResolvedValue({
      signatureHtml: "<div>Alice</div>",
      footerHtml: "",
      signatures: [],
    });
    prisma.user.findUnique.mockResolvedValue({
      pdsUserId: "pds-1",
      ravenDriveEnabled: true,
      driveLinkEndedAt: null,
      scimAccessDisabled: false,
    } as never);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  it("reports ravenDriveReady true when the personal drive is ready without calling PDS or provisioning", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);

    const response = await requestSignature();
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      signatureHtml: "<div>Alice</div>",
      footerHtml: "",
      signatures: [],
      ravenDriveReady: true,
    });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(prisma.user.update).not.toHaveBeenCalled();
  });

  it("reports ravenDriveReady true for a shared-key owner mailbox", async () => {
    vi.stubEnv("PDS_API_KEY", "shared");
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

    const response = await requestSignature();
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      ravenDriveReady: true,
    });
  });

  it("reports ravenDriveReady false when drive is off, not linked, link ended, or server has no drive", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);

    // Off
    prisma.user.findUnique.mockResolvedValue({
      pdsUserId: "pds-1",
      ravenDriveEnabled: false,
      driveLinkEndedAt: null,
      scimAccessDisabled: false,
    } as never);
    expect((await (await requestSignature()).json()).ravenDriveReady).toBe(
      false,
    );

    // Not linked
    prisma.user.findUnique.mockResolvedValue({
      pdsUserId: null,
      ravenDriveEnabled: true,
      driveLinkEndedAt: null,
      scimAccessDisabled: false,
    } as never);
    expect((await (await requestSignature()).json()).ravenDriveReady).toBe(
      false,
    );

    // Link ended
    prisma.user.findUnique.mockResolvedValue({
      pdsUserId: "pds-1",
      ravenDriveEnabled: true,
      driveLinkEndedAt: new Date("2026-12-01T00:00:00Z"),
      scimAccessDisabled: false,
    } as never);
    expect((await (await requestSignature()).json()).ravenDriveReady).toBe(
      false,
    );

    // Server without a drive
    vi.stubEnv("PDS_DOMAIN_ID", "");
    prisma.user.findUnique.mockResolvedValue({
      pdsUserId: "pds-1",
      ravenDriveEnabled: true,
      driveLinkEndedAt: null,
      scimAccessDisabled: false,
    } as never);
    expect((await (await requestSignature()).json()).ravenDriveReady).toBe(
      false,
    );

    expect(fetchMock).not.toHaveBeenCalled();
    expect(prisma.user.update).not.toHaveBeenCalled();
  });
});

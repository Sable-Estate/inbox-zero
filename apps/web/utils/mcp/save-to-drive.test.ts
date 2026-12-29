import { beforeEach, describe, expect, it, vi } from "vitest";
import { EMAIL_ATTACHMENT_LIMITS } from "@inboxzero/email-editor/core";
import { Prisma } from "@/generated/prisma/client";
import prisma from "@/utils/__mocks__/prisma";
import {
  resolveUserDriveConfig,
  saveToDriveForMcp,
} from "@/utils/mcp/save-to-drive";
import {
  createPdsShareLink,
  getPdsConfig,
  pdsCall,
  uploadToPds,
} from "@/utils/mcp/pds";
import {
  loadAttachmentSource,
  openUrlPartSource,
} from "@/utils/mcp/attach-draft";
import { provisionDriveForUser } from "@/utils/mcp/drive-provisioning";
import type { Logger } from "@/utils/logger";
import {
  assertDriveLinkActive,
  checkDriveAccountMatch,
} from "@/utils/mcp/drive-link";

vi.mock("@/utils/prisma");
vi.mock("@/utils/redis", () => ({
  redis: {
    get: vi.fn(async () => null),
    set: vi.fn(async () => "OK"),
    del: vi.fn(async () => 1),
  },
}));
vi.mock("@/utils/email/provider", () => ({
  createEmailProvider: vi.fn(async () => ({ name: "google" })),
}));
vi.mock("@/utils/redis/email-provider-rate-limit", async (importActual) => ({
  ...(await importActual<
    typeof import("@/utils/redis/email-provider-rate-limit")
  >()),
  isEmailProviderRateLimitRedisConfigured: () => false,
  getEmailProviderRateLimitStateFromRedis: async () => null,
}));
vi.mock("@/utils/mcp/email-tools", () => ({ mcpAccountSelectorShape: {} }));
vi.mock("@/utils/mcp/account-selection", () => ({
  resolveMcpEmailAccount: vi.fn(async () => ({
    id: "ea1",
    email: "ana@x.com",
    provider: "google",
  })),
}));
vi.mock("@/utils/mcp/attach-draft", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/utils/mcp/attach-draft")>()),
  loadAttachmentSource: vi.fn(),
  openUrlPartSource: vi.fn(),
}));
vi.mock("@/utils/mcp/drive-provisioning", () => ({
  provisionDriveForUser: vi.fn(),
}));
vi.mock("@/utils/mcp/drive-link", () => ({
  assertDriveLinkActive: vi.fn(async () => undefined),
  checkDriveAccountMatch: vi.fn(async () => ({ ok: true })),
}));
vi.mock("@/utils/mcp/pds", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/utils/mcp/pds")>()),
  getPdsConfig: vi.fn(),
  uploadToPds: vi.fn(),
  createPdsShareLink: vi.fn(),
  pdsCall: vi.fn(),
}));

const logger = {
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
} as unknown as Logger;
const adminConfig = {
  domainId: "gfm",
  accessKeyId: "kid",
  accessKeySecret: "secret",
  parentFileId: "root",
  endpoint: "https://gfm.example.com",
  shareBaseUrl: "https://drive.example.com/s/",
};

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(assertDriveLinkActive).mockResolvedValue(undefined);
  vi.mocked(checkDriveAccountMatch).mockResolvedValue({ ok: true });
  vi.mocked(getPdsConfig).mockReturnValue(adminConfig);
  vi.mocked(pdsCall).mockResolvedValue({
    items: [{ drive_id: "d1" }],
  } as never);
  vi.mocked(uploadToPds).mockResolvedValue({
    driveId: "d1",
    fileId: "f1",
    name: "a.pdf",
    size: 10,
  });
  vi.mocked(createPdsShareLink).mockResolvedValue({
    shareId: "s1",
    url: "https://drive.example.com/s/s1",
    password: undefined,
    expiresAt: "2027-01-01T00:00:00.000Z",
  });
});

describe("resolveUserDriveConfig", () => {
  it("never creates an account or space while resolving a personal drive", async () => {
    prisma.user.findUnique.mockResolvedValue({
      pdsUserId: null,
      ravenDriveEnabled: true,
      _count: { emailAccounts: 1 },
    } as never);
    const { calls, fetchFn } = drive();
    await expect(
      resolveUserDriveConfig({
        config: adminConfig,
        userId: "u1",
        email: "ana@x.com",
        fetchFn,
      }),
    ).rejects.toThrow("Raven Drive is being set up");
    expect(calls).toHaveLength(0);
    expect(prisma.user.update).not.toHaveBeenCalled();
  });

  it("keeps using the stored id after the address changes, without a search", async () => {
    prisma.user.findUnique.mockResolvedValue({
      pdsUserId: "pu1",
      ravenDriveEnabled: true,
    } as never);
    const { calls, fetchFn } = drive();
    const result = await resolveUserDriveConfig({
      config: adminConfig,
      userId: "u1",
      email: "new-address@x.com",
      fetchFn,
    });
    expect(result.userId).toBe("pu1");
    expect(calls.some((url) => url.endsWith("/v2/user/search"))).toBe(false);
    expect(prisma.user.update).not.toHaveBeenCalled();
  });

  it.each([
    true,
    false,
  ])("refuses and never creates a space when the person turned Raven Drive off (createSpace %s)", async (createSpace) => {
    prisma.user.findUnique.mockResolvedValue({
      pdsUserId: null,
      ravenDriveEnabled: false,
    } as never);
    const { calls, fetchFn } = drive();
    await expect(
      resolveUserDriveConfig({
        config: adminConfig,
        userId: "u1",
        email: "ana@x.com",
        fetchFn,
        createSpace,
      }),
    ).rejects.toThrow("Raven Drive can be added in settings.");
    expect(calls).toHaveLength(0);
    expect(prisma.user.update).not.toHaveBeenCalled();
  });

  it("refuses once the drive link has ended", async () => {
    vi.mocked(assertDriveLinkActive).mockRejectedValue(new Error("ended"));
    const { calls, fetchFn } = drive();
    await expect(
      resolveUserDriveConfig({
        config: adminConfig,
        userId: "u1",
        email: "ana@x.com",
        fetchFn,
      }),
    ).rejects.toThrow("ended");
    expect(calls).toHaveLength(0);
  });
});

describe("saveToDriveForMcp links", () => {
  beforeEach(() => {
    prisma.user.findUnique.mockResolvedValue({
      pdsUserId: "pu1",
      ravenDriveEnabled: true,
    } as never);
  });

  it("returns no link by default", async () => {
    mockSource(10);
    const result = await save({});
    expect(result.link).toBeUndefined();
    expect(createPdsShareLink).not.toHaveBeenCalled();
    expect(result.note).toBeUndefined();
  });

  it("still makes a link when one is asked for", async () => {
    mockSource(10);
    const result = await save({ createLink: true });
    expect(result.link?.url).toContain("/s/s1");
    expect(result.note).toBeUndefined();
  });

  it("makes no link for a file over the size limit when createLink is false, and says how to get one", async () => {
    mockSource(EMAIL_ATTACHMENT_LIMITS.maxFileBytes + 1);
    const result = await save({ createLink: false });
    expect(result.link).toBeUndefined();
    expect(createPdsShareLink).not.toHaveBeenCalled();
    expect(result.note).toMatch(/too large to attach/i);
    expect(result.note).toMatch(/save_to_drive again/i);
    expect(result.note).toMatch(/createLink true/i);
  });

  it("makes no link for a file over the size limit when createLink is left out, and says how to get one", async () => {
    mockSource(EMAIL_ATTACHMENT_LIMITS.maxFileBytes + 1);
    const result = await save({});
    expect(result.link).toBeUndefined();
    expect(createPdsShareLink).not.toHaveBeenCalled();
    expect(result.note).toMatch(/too large to attach/i);
    expect(result.note).toMatch(/createLink true/i);
  });

  it("gives no note for a file exactly at the size limit without a link", async () => {
    mockSource(EMAIL_ATTACHMENT_LIMITS.maxFileBytes);
    const result = await save({});
    expect(result.link).toBeUndefined();
    expect(result.note).toBeUndefined();
  });

  it("links a file too big to attach, because it is being sent", async () => {
    mockSource(EMAIL_ATTACHMENT_LIMITS.maxFileBytes + 1);
    const result = await save({ createLink: true });
    expect(result.link?.url).toContain("/s/s1");
    expect(createPdsShareLink).toHaveBeenCalledTimes(1);
    expect(result.note).toBeUndefined();
  });

  it("links the same saved file when a second call asks for a link", async () => {
    mockSource(EMAIL_ATTACHMENT_LIMITS.maxFileBytes + 1);
    const first = await save({ createLink: false });
    expect(first.link).toBeUndefined();
    expect(first.note).toMatch(/too large to attach/i);

    const second = await save({ createLink: true });
    expect(second.file.fileId).toBe(first.file.fileId);
    expect(second.link?.url).toContain("/s/s1");
    expect(second.note).toBeUndefined();
    expect(vi.mocked(createPdsShareLink).mock.calls[0]?.[0]).toMatchObject({
      fileId: first.file.fileId,
    });
  });

  it("a failed share link still reports the file as saved, with a note (outcome 3)", async () => {
    mockSource(10);
    vi.mocked(createPdsShareLink).mockRejectedValue(
      new Error("link service down"),
    );
    const result = await save({ createLink: true });
    expect(result.file.fileId).toBe("f1");
    expect(result.link).toBeUndefined();
    expect(result.linkError).toMatch(/file was saved/i);
    expect(result.linkError).toMatch(/call save_to_drive again/i);
  });

  it("cancels an unrecorded link and never returns both a link and an error", async () => {
    mockSource(10);
    prisma.ravenDriveLink.create.mockRejectedValue(
      new Error("made-up database failure"),
    );
    const result = await save({ createLink: true });
    expect(result.link).toBeUndefined();
    expect(result.linkError).toMatch(/could not be created/i);
    expect(pdsCall).toHaveBeenCalledWith(
      expect.anything(),
      "/v2/share_link/cancel",
      { drive_id: "d1", share_id: "s1" },
      expect.anything(),
      expect.anything(),
    );
  });

  it("retries the record before attempting cancellation", async () => {
    mockSource(10);
    prisma.ravenDriveLink.create
      .mockRejectedValueOnce(new Error("made-up database failure"))
      .mockResolvedValueOnce({} as never);
    vi.mocked(pdsCall).mockImplementation(async (_config, path) => {
      if (path === "/v2/share_link/cancel")
        throw new Error("made-up network failure");
      return { items: [{ drive_id: "d1" }] } as never;
    });
    const result = await save({ createLink: true });
    expect(result.link?.url).toContain("/s/s1");
    expect(result.linkError).toBeUndefined();
    expect(
      vi
        .mocked(pdsCall)
        .mock.calls.filter(([, path]) => path === "/v2/share_link/cancel"),
    ).toHaveLength(0);
    expect(prisma.ravenDriveLink.create).toHaveBeenCalledTimes(2);
  });

  it("makes a working link on retry after the record and cancellation both fail", async () => {
    mockSource(10);
    prisma.ravenDriveLink.create.mockRejectedValue(
      new Error("made-up database failure"),
    );
    vi.mocked(pdsCall).mockImplementation(async (_config, path) => {
      if (path === "/v2/share_link/cancel")
        throw new Error("made-up network failure");
      return { items: [{ drive_id: "d1" }] } as never;
    });
    const first = await save({ createLink: true });
    expect(first.link).toBeUndefined();
    expect(first.linkError).toMatch(/could not be created/i);
    expect(prisma.ravenDriveLink.create).toHaveBeenCalledTimes(3);
    expect(
      vi
        .mocked(pdsCall)
        .mock.calls.filter(([, path]) => path === "/v2/share_link/cancel"),
    ).toHaveLength(3);

    prisma.ravenDriveLink.create.mockResolvedValue({} as never);
    vi.mocked(createPdsShareLink).mockResolvedValue({
      shareId: "s2",
      url: "https://drive.example.com/s/s2",
      password: undefined,
      expiresAt: "2027-01-01T00:00:00.000Z",
    });
    const second = await save({ createLink: true });
    expect(second.link?.url).toContain("/s/s2");
    expect(second.linkError).toBeUndefined();
    expect(createPdsShareLink).toHaveBeenCalledTimes(2);
  });

  it("returns a link whose row was written before the reply was lost", async () => {
    mockSource(10);
    prisma.ravenDriveLink.create
      .mockRejectedValueOnce(new Error("made-up database failure"))
      .mockRejectedValueOnce(
        new Prisma.PrismaClientKnownRequestError("duplicate", {
          code: "P2002",
          clientVersion: "test",
          meta: { target: ["shareId"] },
        }),
      );
    const result = await save({ createLink: true });
    expect(result.link?.url).toContain("/s/s1");
    expect(result.linkError).toBeUndefined();
    expect(
      vi
        .mocked(pdsCall)
        .mock.calls.filter(([, path]) => path === "/v2/share_link/cancel"),
    ).toHaveLength(0);
  });

  it("logs only the error's name and status for a failed share link, never its message (outcome 5)", async () => {
    mockSource(10);
    const err = Object.assign(new Error("secret bucket path /internal/x"), {
      name: "PdsKnownRefusal",
      status: 409,
    });
    vi.mocked(createPdsShareLink).mockRejectedValue(err);
    await save({ createLink: true });
    expect(logger.warn).toHaveBeenCalledWith(
      "Could not create a share link for a saved file",
      { errorName: "PdsKnownRefusal", status: 409 },
    );
    const logged = JSON.stringify(vi.mocked(logger.warn).mock.calls);
    expect(logged).not.toContain("secret bucket path");
  });

  it("streams a link straight to the upload instead of buffering it first", async () => {
    const read = vi.fn().mockResolvedValue(null);
    vi.mocked(openUrlPartSource).mockResolvedValue({
      size: EMAIL_ATTACHMENT_LIMITS.maxFileBytes + 1,
      contentHash: "link-hash",
      filename: "report.pdf",
      mimeType: "application/pdf",
      read,
    });
    const result = await saveToDriveForMcp({
      userId: "u1",
      url: "https://files.example.com/report.pdf",
      createLink: true,
      logger,
      fetchFn: drive().fetchFn,
    });
    expect(loadAttachmentSource).not.toHaveBeenCalled();
    expect(result.link?.url).toContain("/s/s1");
    expect(result.note).toBeUndefined();
    expect(vi.mocked(uploadToPds).mock.calls[0][0]).toMatchObject({
      name: "report.pdf",
      mimeType: "application/pdf",
    });
  });
});

function mockSource(size: number) {
  vi.mocked(loadAttachmentSource).mockResolvedValue({
    content: { length: size },
  } as never);
}

function save(extra: { createLink?: boolean }) {
  return saveToDriveForMcp({
    userId: "u1",
    contentBase64: "AA==",
    filename: "a.pdf",
    logger,
    fetchFn: drive().fetchFn,
    ...extra,
  });
}

function drive() {
  const calls: string[] = [];
  const fetchFn = vi.fn(async (url: string) => {
    calls.push(url);
    if (url.endsWith("/v2/user/search"))
      return json({ items: [{ user_id: "pu1", email: "ana@x.com" }] });
    return json({ items: [{ drive_id: "d1" }] });
  }) as unknown as typeof fetch;
  return { calls, fetchFn };
}

function json(data: unknown) {
  return new Response(JSON.stringify(data), { status: 200 });
}

describe("save drive availability", () => {
  it("waits for provisioning and then saves", async () => {
    prisma.user.findUnique.mockResolvedValue({
      pdsUserId: null,
      ravenDriveEnabled: true,
      _count: { emailAccounts: 1 },
    } as never);
    vi.mocked(provisionDriveForUser).mockImplementation(async () => {
      prisma.user.findUnique.mockResolvedValue({
        pdsUserId: "pu1",
        ravenDriveEnabled: true,
      } as never);
      return { status: "ready", userId: "pu1", driveId: "d1" };
    });
    mockSource(10);
    await save({});
    expect(provisionDriveForUser).toHaveBeenCalledTimes(1);
    expect(uploadToPds).toHaveBeenCalledTimes(1);
  });

  it("polls another process's claim and stops after 20 seconds", async () => {
    vi.useFakeTimers();
    prisma.user.findUnique.mockResolvedValue({
      pdsUserId: null,
      ravenDriveEnabled: true,
      _count: { emailAccounts: 1 },
    } as never);
    vi.mocked(provisionDriveForUser).mockResolvedValue({
      status: "already-provisioning",
    });
    mockSource(10);
    const saving = save({});
    const assertion = expect(saving).rejects.toThrow("being set up");
    await vi.advanceTimersByTimeAsync(20_000);
    await assertion;
    expect(uploadToPds).not.toHaveBeenCalled();
    vi.useRealTimers();
  });

  it("lists a linked person's drive with the admin key even when the shared key is set", async () => {
    vi.mocked(getPdsConfig).mockReturnValue({
      ...adminConfig,
      apiKey: "shared",
    });
    prisma.user.findUnique.mockResolvedValue({
      pdsUserId: "pu1",
      ravenDriveEnabled: true,
    } as never);
    const config = await resolveUserDriveConfig({
      config: { ...adminConfig, apiKey: "shared" },
      userId: "u1",
      email: "ana@x.com",
    });
    expect(config.apiKey).toBeUndefined();
    expect(vi.mocked(pdsCall).mock.calls[0][0].apiKey).toBeUndefined();
  });

  it("tries once more when another process's claim ends without a drive", async () => {
    vi.useFakeTimers();
    const row = (overrides = {}) => ({
      pdsUserId: null,
      ravenDriveEnabled: true,
      driveProvisioningAt: null,
      driveProvisioningAttemptedAt: new Date(),
      _count: { emailAccounts: 1 },
      ...overrides,
    });
    prisma.user.findUnique.mockResolvedValue(row() as never);
    vi.mocked(provisionDriveForUser)
      .mockImplementationOnce(async () => {
        // The sweep holds the claim, and lets go of it a moment later.
        prisma.user.findUnique.mockResolvedValue(
          row({ driveProvisioningAt: new Date() }) as never,
        );
        setTimeout(
          () => prisma.user.findUnique.mockResolvedValue(row() as never),
          1500,
        );
        return { status: "already-provisioning" };
      })
      .mockImplementationOnce(async () => {
        prisma.user.findUnique.mockResolvedValue(
          row({ pdsUserId: "pu1" }) as never,
        );
        return { status: "ready", userId: "pu1", driveId: "d1" };
      });
    mockSource(10);
    const saving = save({});
    await vi.advanceTimersByTimeAsync(5000);
    await saving;
    expect(provisionDriveForUser).toHaveBeenCalledTimes(2);
    expect(uploadToPds).toHaveBeenCalledTimes(1);
    vi.useRealTimers();
  });

  it.each([
    ["off", { ravenDriveEnabled: false }, "can be added in settings"],
    [
      "link-ended",
      { driveLinkEndedAt: new Date() },
      "Ask an admin to add them back",
    ],
  ] as const)("tells a person the settled %s state after waiting for another attempt", async (_name, settledRow, message) => {
    const row = (overrides = {}) => ({
      pdsUserId: null,
      ravenDriveEnabled: true,
      driveProvisioningAt: null,
      driveProvisioningAttemptedAt: new Date(),
      driveLinkEndedAt: null,
      _count: { emailAccounts: 1 },
      ...overrides,
    });
    prisma.user.findUnique.mockResolvedValue(row() as never);
    vi.mocked(provisionDriveForUser).mockImplementationOnce(async () => {
      prisma.user.findUnique.mockResolvedValue(row(settledRow) as never);
      return { status: "already-provisioning" };
    });
    mockSource(10);
    await expect(save({})).rejects.toThrow(message);
    expect(provisionDriveForUser).toHaveBeenCalledTimes(1);
    expect(uploadToPds).not.toHaveBeenCalled();
  });

  it.each([
    "failed",
    "unmatched",
  ] as const)("answers a %s attempt with the failed-save line at once", async (status) => {
    prisma.user.findUnique.mockResolvedValue({
      pdsUserId: null,
      ravenDriveEnabled: true,
      driveProvisioningAttemptedAt: new Date(),
      _count: { emailAccounts: 1 },
    } as never);
    vi.mocked(provisionDriveForUser).mockResolvedValue({ status });
    mockSource(10);
    await expect(save({})).rejects.toThrow(
      "Raven Drive could not be set up for this mailbox",
    );
    expect(uploadToPds).not.toHaveBeenCalled();
  });

  it("saves through the shared key without a personal account", async () => {
    vi.stubEnv("PDS_API_KEY_OWNER_EMAILS", "ana@x.com");
    vi.mocked(getPdsConfig).mockReturnValue({
      ...adminConfig,
      apiKey: "shared",
    });
    prisma.user.findUnique.mockResolvedValue({
      pdsUserId: null,
      ravenDriveEnabled: true,
      _count: { emailAccounts: 1 },
    } as never);
    mockSource(10);
    await save({});
    expect(provisionDriveForUser).not.toHaveBeenCalled();
    expect(uploadToPds).toHaveBeenCalledTimes(1);
  });
});

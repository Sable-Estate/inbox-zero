import { beforeEach, describe, expect, it, vi } from "vitest";
import prisma from "@/utils/prisma";
import {
  checkDriveAccountMatch,
  isDriveAddressVerified,
} from "@/utils/mcp/drive-link";
import {
  provisionDriveForUser,
  provisionMissingDrives,
} from "@/utils/mcp/drive-provisioning";

vi.mock("@/utils/prisma");
vi.mock("@/utils/mcp/drive-link", () => ({
  checkDriveAccountMatch: vi.fn(async () => ({ ok: true })),
  isDriveAddressVerified: vi.fn(async () => true),
}));

const logger = {
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  with: vi.fn(),
} as never;

function person(overrides = {}) {
  return {
    id: "u1",
    email: "person@example.invalid",
    ravenDriveEnabled: true,
    pdsUserId: null,
    driveLinkEndedAt: null,
    emailAccounts: [{ email: "person@example.invalid" }],
    ...overrides,
  };
}

function fakeDrive() {
  const users: { user_id: string; email: string }[] = [];
  const drives: { drive_id: string; owner: string }[] = [];
  const calls: { path: string; body: Record<string, unknown> }[] = [];
  let fail = false;
  const fetchFn = vi.fn(async (url: string, init: RequestInit) => {
    const path = new URL(url).pathname;
    const body = JSON.parse(String(init.body));
    calls.push({ path, body });
    if (fail) return new Response("try later", { status: 503 });
    if (path === "/v2/user/search") {
      return json({ items: users.filter((user) => user.email === body.email) });
    }
    if (path === "/v2/user/create") {
      const user = {
        user_id: `pds-${users.length + 1}`,
        email: String(body.email),
      };
      users.push(user);
      return json(user);
    }
    if (path === "/v2/drive/list") {
      return json({
        items: drives.filter((drive) => drive.owner === body.owner),
      });
    }
    if (path === "/v2/drive/create") {
      const drive = {
        drive_id: `drive-${drives.length + 1}`,
        owner: String(body.owner),
      };
      drives.push(drive);
      return json(drive);
    }
    throw new Error(`Unexpected drive call: ${path}`);
  }) as unknown as typeof fetch;
  return {
    users,
    drives,
    calls,
    fetchFn,
    failNext: () => {
      fail = true;
    },
    recover: () => {
      fail = false;
    },
  };
}

function json(value: unknown) {
  return new Response(JSON.stringify(value), { status: 200 });
}

describe("Raven Drive provisioning", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(checkDriveAccountMatch).mockResolvedValue({ ok: true });
    vi.mocked(isDriveAddressVerified).mockResolvedValue(true);
    vi.stubEnv("PDS_DOMAIN_ID", "example");
    vi.stubEnv("PDS_API_KEY", "");
    vi.stubEnv("PDS_ACCESS_KEY_ID", "test-id");
    vi.stubEnv("PDS_ACCESS_KEY_SECRET", "test-secret");
    vi.mocked(prisma.$queryRaw).mockResolvedValue([] as never);
    vi.mocked(prisma.user.updateMany).mockResolvedValue({ count: 1 });
    vi.mocked(prisma.user.findUnique).mockImplementation(
      (async () => person() as never) as never,
    );
    vi.mocked(prisma.user.findFirst).mockResolvedValue(null);
    vi.mocked(prisma.user.update).mockImplementation((async ({
      data,
    }: never) => {
      const update = data as { pdsUserId?: string };
      if (update.pdsUserId) {
        vi.mocked(prisma.user.findUnique).mockImplementation(
          (async () =>
            person({ pdsUserId: update.pdsUserId }) as never) as never,
        );
      }
      return person() as never;
    }) as never);
  });

  it("makes one account and one standard-size space when two jobs run together", async () => {
    const drive = fakeDrive();
    await Promise.all([
      provisionDriveForUser({ userId: "u1", fetchFn: drive.fetchFn, logger }),
      provisionDriveForUser({ userId: "u1", fetchFn: drive.fetchFn, logger }),
    ]);
    await provisionDriveForUser({
      userId: "u1",
      fetchFn: drive.fetchFn,
      logger,
    });
    expect(drive.users).toHaveLength(1);
    expect(drive.drives).toHaveLength(1);
    expect(
      drive.calls.filter((call) => call.path === "/v2/drive/create")[0].body
        .total_size,
    ).toBe(5 * 1024 ** 3);
  });

  it("retries a failed job without making sign-up fail", async () => {
    vi.useFakeTimers();
    try {
      const drive = fakeDrive();
      drive.failNext();
      const failing = provisionDriveForUser({
        userId: "u1",
        fetchFn: drive.fetchFn,
        logger,
      });
      const failingAssertion = expect(failing).resolves.toMatchObject({
        status: "failed",
      });
      // pdsCall backs off 1s/2s/4s on 503 before giving up.
      await vi.advanceTimersByTimeAsync(8000);
      await failingAssertion;
      drive.recover();
      await expect(
        provisionDriveForUser({ userId: "u1", fetchFn: drive.fetchFn, logger }),
      ).resolves.toMatchObject({ status: "ready" });
      expect(drive.users).toHaveLength(1);
      expect(drive.drives).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("makes nothing for someone who opted out or has no organization", async () => {
    const drive = fakeDrive();
    vi.mocked(prisma.user.findUnique).mockResolvedValue(
      person({ ravenDriveEnabled: false }) as never,
    );
    await expect(
      provisionDriveForUser({ userId: "u1", fetchFn: drive.fetchFn, logger }),
    ).resolves.toEqual({ status: "disabled" });
    vi.mocked(prisma.user.findUnique).mockResolvedValue(
      person({ driveLinkEndedAt: new Date() }) as never,
    );
    await expect(
      provisionDriveForUser({ userId: "u1", fetchFn: drive.fetchFn, logger }),
    ).resolves.toEqual({ status: "no-organization" });
    expect(drive.calls).toHaveLength(0);
  });

  it("turned off while the space is being made: the drive is not stored", async () => {
    const drive = fakeDrive();
    vi.mocked(prisma.user.findUnique)
      .mockResolvedValueOnce(person() as never)
      .mockResolvedValueOnce(person({ ravenDriveEnabled: false }) as never);
    await expect(
      provisionDriveForUser({ userId: "u1", fetchFn: drive.fetchFn, logger }),
    ).resolves.toEqual({ status: "disabled" });
    expect(prisma.user.update).not.toHaveBeenCalled();
  });

  it("makes nothing when the address check refuses the match", async () => {
    const drive = fakeDrive();
    drive.users.push({ user_id: "held", email: "person@example.invalid" });
    vi.mocked(checkDriveAccountMatch).mockResolvedValue({
      ok: false,
      reason: "address belongs to another person",
    });
    await expect(
      provisionDriveForUser({ userId: "u1", fetchFn: drive.fetchFn, logger }),
    ).resolves.toEqual({ status: "unmatched" });
    expect(drive.users).toHaveLength(1);
    expect(drive.drives).toHaveLength(0);
  });

  it("requires a verified address before creating a new account", async () => {
    const drive = fakeDrive();
    vi.mocked(isDriveAddressVerified).mockResolvedValue(false);
    await expect(
      provisionDriveForUser({ userId: "u1", fetchFn: drive.fetchFn, logger }),
    ).resolves.toEqual({ status: "unmatched" });
    expect(
      drive.calls.filter((call) => call.path === "/v2/user/create"),
    ).toHaveLength(0);
  });

  it("sweeps only missing drives and creates none twice", async () => {
    const drive = fakeDrive();
    vi.mocked(prisma.user.findMany).mockResolvedValue([
      { id: "u1" },
      { id: "u1" },
    ] as never);
    const result = await provisionMissingDrives({
      fetchFn: drive.fetchFn,
      logger,
    });
    expect(result).toMatchObject({ attempted: 2, ready: 2 });
    expect(drive.users).toHaveLength(1);
    expect(drive.drives).toHaveLength(1);
    expect(prisma.user.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          ravenDriveEnabled: true,
          pdsUserId: null,
          driveLinkEndedAt: null,
        }),
      }),
    );
  });
});

describe("sweep scheduling and cleanup", () => {
  beforeEach(() => {
    vi.stubEnv("PDS_API_KEY_OWNER_EMAILS", "");
    vi.mocked(prisma.user.updateMany).mockResolvedValue({ count: 1 });
    vi.mocked(prisma.user.findUnique).mockImplementation(
      (async () => person() as never) as never,
    );
    vi.mocked(prisma.user.update).mockResolvedValue(person() as never);
    vi.mocked(checkDriveAccountMatch).mockResolvedValue({ ok: true });
    vi.mocked(isDriveAddressVerified).mockResolvedValue(true);
  });
  it("makes no account for a shared-key first mailbox", async () => {
    vi.stubEnv("PDS_API_KEY_OWNER_EMAILS", "person@example.invalid");
    const drive = fakeDrive();
    await expect(
      provisionDriveForUser({ userId: "u1", fetchFn: drive.fetchFn, logger }),
    ).resolves.toEqual({ status: "shared-key" });
    expect(prisma.user.updateMany).toHaveBeenCalledWith({
      where: { id: "u1" },
      data: { driveProvisioningAttemptedAt: expect.any(Date) },
    });
    expect(drive.calls).toHaveLength(0);
  });

  it("does not throw when claim cleanup fails", async () => {
    const drive = fakeDrive();
    vi.mocked(prisma.user.updateMany)
      .mockResolvedValueOnce({ count: 1 })
      .mockRejectedValueOnce(new Error("cleanup failed"));
    await expect(
      provisionDriveForUser({ userId: "u1", fetchFn: drive.fetchFn, logger }),
    ).resolves.toMatchObject({ status: "ready" });
  });

  it("moves past fifty unmatched people on the next sweep", async () => {
    const drive = fakeDrive();
    let sweep = 0;
    vi.mocked(prisma.user.findMany).mockImplementation((async () => {
      const start = sweep++ * 50;
      return Array.from({ length: sweep === 1 ? 50 : 10 }, (_, index) => ({
        id: `u${start + index}`,
      })) as never;
    }) as never);
    vi.mocked(prisma.user.findUnique).mockImplementation((async ({
      where,
    }: never) => {
      const id = Number((where as { id: string }).id.slice(1));
      return person({
        id: `u${id}`,
        email: `person${id}@example.invalid`,
        emailAccounts: [{ email: `person${id}@example.invalid` }],
      }) as never;
    }) as never);
    vi.mocked(isDriveAddressVerified).mockImplementation(
      (async ({ email }: never) =>
        Number((email as string).match(/\d+/)?.[0]) >= 50) as never,
    );
    await provisionMissingDrives({ fetchFn: drive.fetchFn, logger });
    expect(drive.drives).toHaveLength(0);
    await provisionMissingDrives({ fetchFn: drive.fetchFn, logger });
    expect(drive.drives).toHaveLength(10);
    expect(prisma.user.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        orderBy: {
          driveProvisioningAttemptedAt: { sort: "asc", nulls: "first" },
        },
      }),
    );
  });
});

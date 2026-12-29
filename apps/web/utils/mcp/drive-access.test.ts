import { beforeEach, describe, expect, it, vi } from "vitest";
import prisma from "@/utils/prisma";
import {
  getRavenDriveStatus,
  getUnlinkedDriveStatus,
} from "@/utils/mcp/drive-access";

vi.mock("@/utils/prisma");

function person(overrides = {}) {
  return {
    pdsUserId: null,
    ravenDriveEnabled: true,
    driveLinkEndedAt: null,
    driveProvisioningAt: null,
    driveProvisioningAttemptedAt: null,
    _count: { emailAccounts: 1 },
    ...overrides,
  };
}

async function statusOf(overrides = {}) {
  vi.mocked(prisma.user.findUnique).mockResolvedValue(
    person(overrides) as never,
  );
  return getRavenDriveStatus("u1");
}

describe("getRavenDriveStatus", () => {
  beforeEach(() => vi.clearAllMocks());

  it("is off, or ready once a drive is linked", async () => {
    await expect(statusOf({ ravenDriveEnabled: false })).resolves.toBe("off");
    await expect(statusOf({ pdsUserId: "pds-1" })).resolves.toBe("ready");
  });

  it("is not-linked after an attempt that left no drive", async () => {
    await expect(
      statusOf({ driveProvisioningAttemptedAt: new Date() }),
    ).resolves.toBe("not-linked");
  });

  it("is setting-up while a young claim runs or before the first attempt", async () => {
    await expect(
      statusOf({
        driveProvisioningAt: new Date(Date.now() - 60_000),
        driveProvisioningAttemptedAt: new Date(),
      }),
    ).resolves.toBe("setting-up");
    await expect(statusOf()).resolves.toBe("setting-up");
  });

  it("is not-linked when a claim is older than ten minutes", async () => {
    await expect(
      statusOf({
        driveProvisioningAt: new Date(Date.now() - 11 * 60_000),
        driveProvisioningAttemptedAt: new Date(),
      }),
    ).resolves.toBe("not-linked");
  });

  it("is link-ended when the link ended, and not-linked without a mailbox", async () => {
    await expect(statusOf({ driveLinkEndedAt: new Date() })).resolves.toBe(
      "link-ended",
    );
    await expect(statusOf({ _count: { emailAccounts: 0 } })).resolves.toBe(
      "not-linked",
    );
  });
});

describe("getUnlinkedDriveStatus", () => {
  it("never waits for a person who has no mailbox", () => {
    expect(
      getUnlinkedDriveStatus({
        driveLinkEndedAt: null,
        driveProvisioningAt: null,
        driveProvisioningAttemptedAt: null,
        mailboxCount: 0,
      }),
    ).toBe("not-linked");
  });
});

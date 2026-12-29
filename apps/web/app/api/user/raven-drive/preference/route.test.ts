import { beforeEach, describe, expect, it, vi } from "vitest";
import prisma from "@/utils/prisma";

const { mockGetPdsConfig } = vi.hoisted(() => ({ mockGetPdsConfig: vi.fn() }));

vi.mock("@/utils/prisma");
vi.mock("@/utils/mcp/pds", () => ({ getPdsConfig: mockGetPdsConfig }));
vi.mock("@/utils/middleware", () => ({
  withAuth: (_name: string, handler: (request: unknown) => unknown) => () =>
    handler({ auth: { userId: "user-1" } }),
}));

import { GET } from "./route";

const read = async () => (await (GET as any)()).json();

describe("raven drive preference route", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockGetPdsConfig.mockReturnValue({ domainId: "d" });
  });

  it("is absent when the server has no drive", async () => {
    mockGetPdsConfig.mockReturnValue(null);
    await expect(read()).resolves.toEqual({ configured: false });
    expect(prisma.user.findUnique).not.toHaveBeenCalled();
  });

  const row = (overrides = {}) => ({
    ravenDriveEnabled: true,
    pdsUserId: null,
    driveLinkEndedAt: null,
    driveProvisioningAt: null,
    driveProvisioningAttemptedAt: null,
    emailAccounts: [{ email: "person@example.invalid" }],
    ...overrides,
  });

  it.each([
    ["ready", row({ pdsUserId: "p" })],
    ["off", row({ ravenDriveEnabled: false, pdsUserId: "p" })],
    ["link-ended", row({ pdsUserId: "p", driveLinkEndedAt: new Date() })],
    ["setting-up", row()],
    [
      "setting-up",
      row({
        driveProvisioningAt: new Date(),
        driveProvisioningAttemptedAt: new Date(),
      }),
    ],
    // no organization
    ["unavailable", row({ emailAccounts: [] })],
    // failed or no match: attempted, nothing running, no drive
    ["unavailable", row({ driveProvisioningAttemptedAt: new Date() })],
  ])("reports %s", async (status, user) => {
    vi.mocked(prisma.user.findUnique).mockResolvedValue(user as never);
    await expect(read()).resolves.toEqual({ configured: true, status });
  });

  it("shared key: unavailable", async () => {
    vi.stubEnv("PDS_API_KEY_OWNER_EMAILS", "person@example.invalid");
    vi.mocked(prisma.user.findUnique).mockResolvedValue(row() as never);
    await expect(read()).resolves.toEqual({
      configured: true,
      status: "unavailable",
    });
    vi.unstubAllEnvs();
  });
});

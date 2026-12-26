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

  it.each([
    [
      { ravenDriveEnabled: true, pdsUserId: null, driveLinkEndedAt: null },
      true,
      false,
      false,
    ],
    [
      { ravenDriveEnabled: true, pdsUserId: "p", driveLinkEndedAt: null },
      true,
      true,
      false,
    ],
    [
      { ravenDriveEnabled: false, pdsUserId: "p", driveLinkEndedAt: null },
      false,
      true,
      false,
    ],
    [
      { ravenDriveEnabled: true, pdsUserId: "p", driveLinkEndedAt: new Date() },
      true,
      true,
      true,
    ],
  ])("reports %j", async (row, enabled, ready, linkEnded) => {
    vi.mocked(prisma.user.findUnique).mockResolvedValue(row as never);
    await expect(read()).resolves.toEqual({
      configured: true,
      enabled,
      ready,
      linkEnded,
    });
  });
});

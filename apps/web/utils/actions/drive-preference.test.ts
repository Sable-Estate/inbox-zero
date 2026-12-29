import { beforeEach, describe, expect, it, vi } from "vitest";
import { after } from "next/server";
import prisma from "@/utils/prisma";
import { getPdsConfig } from "@/utils/mcp/pds";
import { updateRavenDrivePreferenceAction } from "@/utils/actions/drive-preference";
import { getRavenDriveStatus } from "@/utils/mcp/drive-access";
import { provisionDriveForUser } from "@/utils/mcp/drive-provisioning";

vi.mock("@/utils/prisma");
vi.mock("@/utils/mcp/drive-access", () => ({ getRavenDriveStatus: vi.fn() }));
vi.mock("@/utils/mcp/pds", () => ({ getPdsConfig: vi.fn() }));
vi.mock("@/utils/auth", () => ({
  auth: vi.fn(async () => ({
    user: { id: "user-1", email: "person@example.invalid" },
  })),
}));
vi.mock("@/utils/mcp/drive-provisioning", () => ({
  provisionDriveForUser: vi.fn(),
}));
vi.mock("next/server", async (importOriginal) => ({
  ...(await importOriginal<typeof import("next/server")>()),
  after: vi.fn(),
}));

describe("Raven Drive preference", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(getPdsConfig).mockReturnValue({ domainId: "d" } as never);
    vi.mocked(prisma.user.findUnique).mockResolvedValue({
      driveLinkEndedAt: null,
    } as never);
    vi.mocked(provisionDriveForUser).mockResolvedValue({ status: "disabled" });
    vi.mocked(after).mockImplementation((() => undefined) as never);
  });

  it("stores the choice and starts provisioning when enabled", async () => {
    vi.mocked(after).mockImplementation(((work: () => void) => {
      work();
    }) as never);
    const result = await updateRavenDrivePreferenceAction({ enabled: true });
    expect(result?.data).toEqual({ enabled: true });
    expect(prisma.user.update).toHaveBeenCalledWith({
      where: { id: "user-1" },
      data: { ravenDriveEnabled: true, driveProvisioningAttemptedAt: null },
    });
    expect(provisionDriveForUser).toHaveBeenCalledWith(
      expect.objectContaining({ userId: "user-1" }),
    );
  });

  it("turning off stores only the choice and deletes nothing", async () => {
    const result = await updateRavenDrivePreferenceAction({ enabled: false });
    expect(result?.data).toEqual({ enabled: false });
    expect(prisma.user.update).toHaveBeenCalledWith({
      where: { id: "user-1" },
      data: { ravenDriveEnabled: false },
    });
    expect(provisionDriveForUser).not.toHaveBeenCalled();
    expect(prisma.user.delete).not.toHaveBeenCalled();
  });

  it("refuses to turn on when the drive link ended", async () => {
    vi.mocked(prisma.user.findUnique).mockResolvedValue({
      driveLinkEndedAt: new Date(),
    } as never);
    const result = await updateRavenDrivePreferenceAction({ enabled: true });
    expect(result?.serverError).toBeTruthy();
    expect(prisma.user.update).not.toHaveBeenCalled();
  });

  it("refuses to turn on when the server has no drive", async () => {
    vi.mocked(getPdsConfig).mockReturnValue(null);
    const result = await updateRavenDrivePreferenceAction({ enabled: true });
    expect(result?.serverError).toBeTruthy();
    expect(prisma.user.update).not.toHaveBeenCalled();
  });

  it("makes the drive itself when another process's link-only claim ended without one", async () => {
    vi.useFakeTimers();
    try {
      vi.mocked(after).mockImplementation(((work: () => void) => {
        work();
      }) as never);
      vi.mocked(provisionDriveForUser)
        .mockResolvedValueOnce({ status: "already-provisioning" })
        .mockResolvedValueOnce({ status: "ready", userId: "p", driveId: "d" });
      vi.mocked(getRavenDriveStatus)
        .mockResolvedValueOnce("setting-up")
        .mockResolvedValueOnce("not-linked");
      await updateRavenDrivePreferenceAction({ enabled: true });
      await vi.advanceTimersByTimeAsync(2000);
      expect(provisionDriveForUser).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("stops without an error when the claim still runs after twenty checks", async () => {
    vi.useFakeTimers();
    try {
      vi.mocked(after).mockImplementation(((work: () => void) => {
        work();
      }) as never);
      vi.mocked(provisionDriveForUser).mockResolvedValue({
        status: "already-provisioning",
      });
      vi.mocked(getRavenDriveStatus).mockResolvedValue("setting-up");
      const result = await updateRavenDrivePreferenceAction({ enabled: true });
      await vi.advanceTimersByTimeAsync(25_000);
      expect(result?.serverError).toBeUndefined();
      expect(provisionDriveForUser).toHaveBeenCalledTimes(1);
      expect(getRavenDriveStatus).toHaveBeenCalledTimes(20);
    } finally {
      vi.useRealTimers();
    }
  });
});

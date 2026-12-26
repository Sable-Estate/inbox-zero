import { beforeEach, describe, expect, it, vi } from "vitest";
import { syncStorageForEmailAccount } from "@/utils/storage-ledger/run";
import { createScopedLogger } from "@/utils/logger";
import { getPdsConfig } from "@/utils/mcp/pds";
import { getRavenDriveStatus } from "@/utils/mcp/drive-access";

const mocks = vi.hoisted(() => ({
  findStorage: vi.fn(),
  enabled: vi.fn(),
  getToken: vi.fn(),
  syncConnection: vi.fn(),
  listTeamSpaces: vi.fn(),
  resolveDriveSpace: vi.fn(),
  ownDrive: vi.fn(),
}));

vi.mock("@/utils/prisma", () => ({
  default: {
    emailAccount: { findUnique: vi.fn(async () => ({ userId: "u1" })) },
    driveConnection: { findMany: vi.fn(async () => []) },
    storageConnection: { findMany: mocks.findStorage },
    storageSyncState: {
      findUnique: vi.fn(async () => null),
      findMany: vi.fn(async () => []),
      deleteMany: vi.fn(),
    },
    storageFile: { deleteMany: vi.fn() },
    $transaction: vi.fn(async (ops: unknown[]) => ops),
  },
}));
vi.mock("@/utils/storage/oauth", () => ({
  isStorageProviderEnabled: mocks.enabled,
}));
vi.mock("@/utils/storage/token", () => ({
  getStorageAccessToken: mocks.getToken,
}));
vi.mock("@/utils/mcp/pds", () => ({
  getPdsConfig: vi.fn(() => null),
  pdsCall: vi.fn(),
}));
vi.mock("@/utils/mcp/drive-access", () => ({
  getRavenDriveStatus: vi.fn(async () => "off"),
}));
vi.mock("@/utils/mcp/drive-folders", () => ({
  ownDrive: mocks.ownDrive,
  resolveDriveSpace: mocks.resolveDriveSpace,
}));
vi.mock("@/utils/mcp/team-spaces", () => ({
  listTeamSpaces: mocks.listTeamSpaces,
}));
vi.mock("@/utils/drive/provider", () => ({
  createDriveProviderWithRefresh: vi.fn(),
}));
vi.mock("@/utils/storage-ledger/sync", () => ({
  getConnectionKey: vi.fn(() => "raven:e1"),
  syncStorageConnection: mocks.syncConnection,
}));

const logger = createScopedLogger("run-test");

describe("syncStorageForEmailAccount", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(getPdsConfig).mockReturnValue(null);
    vi.mocked(getRavenDriveStatus).mockResolvedValue("off");
    mocks.findStorage.mockResolvedValue([
      { id: "s1", provider: "dropbox" },
      { id: "s2", provider: "box" },
    ]);
    mocks.syncConnection.mockResolvedValue("ok");
  });

  it("skips connections whose provider switch is off", async () => {
    mocks.enabled.mockImplementation((p: string) => p === "box");
    const outcomes = await syncStorageForEmailAccount({
      emailAccountId: "e1",
      includeRaven: false,
      logger,
    });
    expect(mocks.syncConnection).toHaveBeenCalledTimes(1);
    expect(mocks.syncConnection.mock.calls[0][0].target.source).toBe("box");
    expect(outcomes.map((o) => o.source)).toEqual(["box"]);
  });

  it("skips Raven Drive without error when it is off", async () => {
    vi.mocked(getPdsConfig).mockReturnValue({ domainId: "test" } as never);
    const outcomes = await syncStorageForEmailAccount({
      emailAccountId: "e1",
      includeRaven: true,
      logger,
    });
    expect(outcomes.some((outcome) => outcome.source === "raven_drive")).toBe(
      false,
    );
    expect(mocks.syncConnection).not.toHaveBeenCalledWith(
      expect.objectContaining({
        target: expect.objectContaining({ source: "raven_drive" }),
      }),
    );
  });
});

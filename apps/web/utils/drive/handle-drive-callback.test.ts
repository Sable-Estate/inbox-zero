import { beforeEach, describe, expect, it, vi } from "vitest";
import prisma from "@/utils/__mocks__/prisma";

vi.mock("@/utils/prisma");

import { upsertDriveConnection } from "@/utils/drive/handle-drive-callback";

const params = {
  provider: "google" as const,
  email: "new@example.invalid",
  emailAccountId: "mailbox",
  accessToken: "made-up-access",
  refreshToken: "made-up-refresh",
  expiresAt: null,
};

describe("upsertDriveConnection", () => {
  beforeEach(() => vi.clearAllMocks());

  it("another account clears files and cursor atomically but keeps the link", async () => {
    prisma.driveConnection.findUnique.mockResolvedValue({
      id: "drive-link",
      email: "old@example.invalid",
    } as never);
    prisma.$transaction.mockResolvedValue([] as never);

    await upsertDriveConnection(params);

    expect(prisma.$transaction).toHaveBeenCalledTimes(1);
    expect(prisma.storageFile.deleteMany).toHaveBeenCalledWith({
      where: { driveConnectionId: "drive-link" },
    });
    expect(prisma.storageSyncState.deleteMany).toHaveBeenCalledWith({
      where: { driveConnectionId: "drive-link" },
    });
    expect(prisma.driveConnection.update).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: "drive-link" } }),
    );
  });

  it("the same account ignoring email case keeps its rows", async () => {
    prisma.driveConnection.findUnique.mockResolvedValue({
      id: "drive-link",
      email: "NEW@example.invalid",
    } as never);

    await upsertDriveConnection(params);

    expect(prisma.driveConnection.upsert).toHaveBeenCalledTimes(1);
    expect(prisma.$transaction).not.toHaveBeenCalled();
    expect(prisma.storageFile.deleteMany).not.toHaveBeenCalled();
  });
});

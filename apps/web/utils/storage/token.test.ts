import { beforeEach, describe, expect, it, vi } from "vitest";
import prisma from "@/utils/__mocks__/prisma";
import { SafeError } from "@/utils/error";
import { createTestLogger } from "@/__tests__/helpers";

vi.mock("@/utils/prisma");
vi.mock("@/env", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/env")>();
  return {
    env: { ...actual.env, DROPBOX_CLIENT_ID: "i", DROPBOX_CLIENT_SECRET: "s" },
  };
});

import { getStorageAccessToken } from "@/utils/storage/token";

const logger = createTestLogger();
const expired = {
  id: "conn1",
  provider: "dropbox" as const,
  accessToken: "old",
  refreshToken: "refresh",
  expiresAt: new Date(Date.now() - 1000),
};

describe("getStorageAccessToken", () => {
  beforeEach(() => vi.clearAllMocks());

  it("marks the connection disconnected and raises a user-safe error when refresh is rejected", async () => {
    const fetchFn = vi.fn(
      async () => new Response("{}", { status: 400 }),
    ) as unknown as typeof fetch;
    const error = await getStorageAccessToken({
      connection: expired,
      logger,
      fetchFn,
    }).catch((e) => e);
    expect(error).toBeInstanceOf(SafeError);
    expect(error.safeMessage).toContain("reconnect");
    expect(prisma.storageConnection.update).toHaveBeenCalledWith({
      where: { id: "conn1" },
      data: { isConnected: false },
    });
  });

  it("does not disconnect on a transient failure", async () => {
    const fetchFn = vi.fn(
      async () => new Response("{}", { status: 503 }),
    ) as unknown as typeof fetch;
    await expect(
      getStorageAccessToken({ connection: expired, logger, fetchFn }),
    ).rejects.not.toBeInstanceOf(SafeError);
    expect(prisma.storageConnection.update).not.toHaveBeenCalled();
  });

  it("returns a still-valid token without calling the provider", async () => {
    const fetchFn = vi.fn() as unknown as typeof fetch;
    const token = await getStorageAccessToken({
      connection: { ...expired, expiresAt: new Date(Date.now() + 3_600_000) },
      logger,
      fetchFn,
    });
    expect(token).toBe("old");
    expect(fetchFn).not.toHaveBeenCalled();
  });
});

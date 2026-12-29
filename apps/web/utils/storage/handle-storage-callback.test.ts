import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import prisma from "@/utils/__mocks__/prisma";
import { createTestLogger } from "@/__tests__/helpers";
import { generateSignedOAuthState } from "@/utils/oauth/state";

vi.mock("@/utils/prisma");
vi.mock("@/utils/auth", () => ({ auth: vi.fn() }));
vi.mock("@/utils/storage/oauth", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/utils/storage/oauth")>()),
  exchangeStorageCode: vi.fn(async () => ({
    accessToken: "a",
    refreshToken: "r",
    expiresAt: null,
  })),
  fetchStorageAccount: vi.fn(async () => ({
    email: "me@example.com",
    accountId: "acc",
  })),
}));

import { auth } from "@/utils/auth";
import { exchangeStorageCode } from "@/utils/storage/oauth";
import { handleStorageCallback } from "@/utils/storage/handle-storage-callback";

const logger = createTestLogger();

function callback({ cookie, state }: { cookie?: string; state?: string }) {
  const url = new URL("http://localhost:3000/api/storage/dropbox/callback");
  url.searchParams.set("code", "code-0123456789");
  if (state) url.searchParams.set("state", state);
  return new NextRequest(url, {
    headers: cookie ? { cookie: `storage_state=${cookie}` } : {},
  });
}

const signed = (emailAccountId = "acc1", provider = "dropbox") =>
  generateSignedOAuthState({ emailAccountId, type: "storage", provider });

describe("handleStorageCallback refusals", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(auth).mockResolvedValue({ user: { id: "u1" } } as never);
  });

  it("refuses a state that does not match the cookie", async () => {
    const response = await handleStorageCallback(
      callback({ cookie: signed(), state: signed() }),
      "dropbox",
      logger,
    );
    expect(response.headers.get("location")).toContain("error=invalid_state");
    expect(exchangeStorageCode).not.toHaveBeenCalled();
    expect(prisma.storageConnection.upsert).not.toHaveBeenCalled();
  });

  it("refuses a state minted for the other provider", async () => {
    const state = signed("acc1", "box");
    const response = await handleStorageCallback(
      callback({ cookie: state, state }),
      "dropbox",
      logger,
    );
    expect(response.headers.get("location")).toContain(
      "error=invalid_state_format",
    );
    expect(prisma.storageConnection.upsert).not.toHaveBeenCalled();
  });

  it("refuses an email account that belongs to someone else", async () => {
    prisma.emailAccount.findFirst.mockResolvedValue(null);
    const state = signed("someone-elses");
    const response = await handleStorageCallback(
      callback({ cookie: state, state }),
      "dropbox",
      logger,
    );
    expect(response.headers.get("location")).toContain("error=forbidden");
    expect(exchangeStorageCode).not.toHaveBeenCalled();
    expect(prisma.storageConnection.upsert).not.toHaveBeenCalled();
  });
});

describe("handleStorageCallback success", () => {
  beforeEach(() => {
    vi.mocked(auth).mockResolvedValue({ user: { id: "u1" } } as never);
    prisma.emailAccount.findFirst.mockResolvedValue({ id: "acc1" } as never);
    prisma.storageConnection.upsert.mockResolvedValue({ id: "sc1" } as never);
  });

  it("stores the connection in StorageConnection, never DriveConnection", async () => {
    const state = signed();
    const response = await handleStorageCallback(
      callback({ cookie: state, state }),
      "dropbox",
      logger,
    );
    expect(response.headers.get("location")).toContain(
      "message=storage_connected",
    );
    expect(prisma.storageConnection.upsert).toHaveBeenCalledTimes(1);
    expect(prisma.driveConnection.upsert).not.toHaveBeenCalled();
  });

  it("deletes the old row when another provider account is linked", async () => {
    prisma.storageConnection.findUnique.mockResolvedValue({
      id: "old-link",
      email: "old@example.invalid",
      providerAccountId: "old-account",
    } as never);
    const state = signed();
    await handleStorageCallback(
      callback({ cookie: state, state }),
      "dropbox",
      logger,
    );
    expect(prisma.storageConnection.delete).toHaveBeenCalledWith({
      where: { id: "old-link" },
    });
    expect(prisma.storageConnection.upsert).toHaveBeenCalledTimes(1);
  });

  it("keeps rows when the same account is linked again", async () => {
    prisma.storageConnection.findUnique.mockResolvedValue({
      id: "old-link",
      email: "old@example.invalid",
      providerAccountId: "acc",
    } as never);
    const state = signed();
    await handleStorageCallback(
      callback({ cookie: state, state }),
      "dropbox",
      logger,
    );
    expect(prisma.storageConnection.delete).not.toHaveBeenCalled();
  });
});

import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const { listMock, runMock } = vi.hoisted(() => ({
  listMock: vi.fn(),
  runMock: vi.fn(),
}));

vi.mock("@/env", () => ({ env: { CRON_SECRET: "cron-secret" } }));
vi.mock("@/utils/error", () => ({ captureException: vi.fn() }));
vi.mock("@/utils/imap/run-sync", () => ({
  listImapMailboxesToSync: (...args: unknown[]) => listMock(...args),
  runImapSync: (...args: unknown[]) => runMock(...args),
}));
vi.mock("@/utils/middleware", async () => {
  const { createWithErrorTestMiddleware } = await vi.importActual<
    typeof import("@/__tests__/helpers")
  >("@/__tests__/helpers");
  return createWithErrorTestMiddleware();
});

import { GET } from "./route";

const URL = "http://localhost:3000/api/cron/imap-sync";
const context = { params: Promise.resolve({}) };
const authorized = () =>
  new NextRequest(URL, { headers: { authorization: "Bearer cron-secret" } });

describe("imap sync cron route", () => {
  beforeEach(() => vi.clearAllMocks());

  it("rejects requests without the cron secret", async () => {
    expect((await GET(new NextRequest(URL), context)).status).toBe(401);
    expect(listMock).not.toHaveBeenCalled();
  });

  it("reads every mailbox and keeps going when one fails", async () => {
    listMock.mockResolvedValue(["a", "b", "c"]);
    runMock.mockImplementation(async ({ emailAccountId }) => {
      if (emailAccountId === "b") throw new Error("server down");
      return emailAccountId === "c"
        ? { status: "busy" }
        : { status: "synced", newMessageIds: [], failedFolders: [] };
    });
    const response = await GET(authorized(), context);
    await expect(response.json()).resolves.toEqual({
      mailboxes: 3,
      synced: 1,
      skipped: 1,
      failed: 1,
    });
  });

  it("counts a mailbox with a folder that could not be read as failed", async () => {
    listMock.mockResolvedValue(["a", "b"]);
    runMock.mockImplementation(async ({ emailAccountId }) => ({
      status: "synced",
      newMessageIds: [],
      failedFolders: emailAccountId === "a" ? ["INBOX"] : [],
    }));
    const response = await GET(authorized(), context);
    await expect(response.json()).resolves.toEqual({
      mailboxes: 2,
      synced: 1,
      skipped: 0,
      failed: 1,
    });
  });
});

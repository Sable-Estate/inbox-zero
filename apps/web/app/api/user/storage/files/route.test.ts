import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { searchStorageFiles } from "@/utils/storage-ledger/search";

vi.mock("@/utils/middleware", () => ({
  withEmailAccount: (_scope: string, handler: unknown) => handler,
}));
vi.mock("@/utils/storage-ledger/search", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("@/utils/storage-ledger/search")>();
  return { ...actual, searchStorageFiles: vi.fn() };
});

import { GET } from "./route";

const routeContext = { params: Promise.resolve({}) };

function request(url: string) {
  const req = new NextRequest(url);
  (req as unknown as { auth: unknown }).auth = {
    userId: "user_1",
    emailAccountId: "acc_1",
    email: "me@example.com",
  };
  return req;
}

describe("GET /api/user/storage/files", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(searchStorageFiles).mockResolvedValue({
      files: [],
      nextCursor: undefined,
      sources: [],
    });
  });

  it("spans all the user's own mailboxes with scope=all", async () => {
    await GET(
      request("http://localhost/api/user/storage/files?scope=all"),
      routeContext,
    );
    expect(searchStorageFiles).toHaveBeenCalledWith(
      expect.objectContaining({ userId: "user_1", withSources: true }),
    );
    expect(vi.mocked(searchStorageFiles).mock.calls[0][0]).not.toHaveProperty(
      "emailAccountId",
    );
  });

  it("keeps the single active mailbox by default", async () => {
    await GET(request("http://localhost/api/user/storage/files"), routeContext);
    expect(searchStorageFiles).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: "user_1",
        emailAccountId: "acc_1",
        withSources: true,
      }),
    );
  });

  it("passes the filters through without the scope flag", async () => {
    await GET(
      request(
        "http://localhost/api/user/storage/files?scope=all&type=pdf&query=lease",
      ),
      routeContext,
    );
    const args = vi.mocked(searchStorageFiles).mock.calls[0][0];
    expect(args.filters.type).toBe("pdf");
    expect(args.filters.query).toBe("lease");
    expect(args.filters).not.toHaveProperty("scope");
  });
});

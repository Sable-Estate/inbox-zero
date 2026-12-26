import { beforeEach, describe, expect, it, vi } from "vitest";
import prisma from "@/utils/__mocks__/prisma";
import { getSignInHistory, HISTORY_PAGE_SIZE } from "@/utils/devices/history";

vi.mock("@/utils/prisma");

const row = (id: string) => ({
  id,
  createdAt: new Date("2026-12-12T09:00:00Z"),
  event: "SIGNED_IN",
  method: "GOOGLE",
  ipAddress: "203.0.113.4",
  userAgent: "Mozilla/5.0 (Windows NT 10.0) Chrome/130.0 Safari/537.36",
  appName: null,
});

describe("getSignInHistory", () => {
  beforeEach(() => vi.clearAllMocks());

  it("gives the newest 20 of this person, and a cursor when there are more", async () => {
    prisma.signInLog.findMany.mockResolvedValue(
      Array.from({ length: HISTORY_PAGE_SIZE + 1 }, (_, i) =>
        row(`log-${i}`),
      ) as never,
    );

    const page = await getSignInHistory({ userId: "user-1" });

    expect(prisma.signInLog.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { userId: "user-1" },
        take: HISTORY_PAGE_SIZE + 1,
      }),
    );
    expect(page.items).toHaveLength(HISTORY_PAGE_SIZE);
    expect(page.nextCursor).toBe(`log-${HISTORY_PAGE_SIZE - 1}`);
    expect(page.items[0]).toMatchObject({
      ipAddress: "203.0.113.4",
      device: { kind: "browser", browser: "Chrome", os: "Windows" },
    });
  });

  it("has no cursor on the last page", async () => {
    prisma.signInLog.findMany.mockResolvedValue([row("log-1")] as never);

    expect(
      (await getSignInHistory({ userId: "user-1" })).nextCursor,
    ).toBeNull();
  });
});

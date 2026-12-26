import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import prisma from "@/utils/__mocks__/prisma";

vi.mock("@/utils/prisma");
vi.mock("@/utils/mcp/connections", () => ({
  listMcpConnections: vi.fn(async () => [
    {
      clientId: "app-1",
      name: "Notes helper",
      scopes: ["mcp:read"],
      accessToken: "SECRET-ACCESS-TOKEN",
    },
  ]),
}));
vi.mock("@/utils/middleware", async () => {
  const { createWithAuthTestMiddleware } = await vi.importActual<
    typeof import("@/__tests__/helpers")
  >("@/__tests__/helpers");

  return createWithAuthTestMiddleware({
    auth: { userId: "user-1", sessionId: "session-here" },
  });
});

import { GET } from "./route";

describe("GET /api/user/devices", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    prisma.session.findMany.mockResolvedValue([
      {
        id: "session-here",
        createdAt: new Date("2026-12-12T09:00:00Z"),
        userAgent: "Mozilla/5.0 (Windows NT 10.0) Chrome/130.0 Safari/537.36",
        sessionToken: "SECRET-SESSION-TOKEN",
        ipAddress: "203.0.113.50",
      },
    ] as never);
    prisma.apiKey.findMany.mockResolvedValue([
      {
        id: "key-1",
        name: "Report",
        emailAccountId: "mailbox-1",
        hashedKey: "SECRET-HASHED-KEY",
      },
    ] as never);
    prisma.emailAccount.findMany.mockResolvedValue([
      {
        id: "mailbox-1",
        email: "me@example.com",
        user: { email: "me@example.com" },
        account: {
          provider: "google",
          disconnectedAt: null,
          refresh_token: "SECRET-REFRESH-TOKEN",
        },
        calendarConnections: [
          {
            id: "cal-1",
            provider: "google",
            email: "cal@example.com",
            isConnected: true,
            accessToken: "SECRET-CALENDAR-TOKEN",
          },
        ],
        driveConnections: [],
        storageConnections: [],
        chatReadConnections: [],
        messagingChannels: [],
        mcpConnections: [],
      },
    ] as never);
  });

  it("no secret in the answer of the route", async () => {
    const response = await GET(
      new NextRequest("http://localhost/api/user/devices?userId=user-2"),
      {} as never,
    );
    const text = await response.text();

    expect(response.status).toBe(200);
    expect(text).not.toMatch(/SECRET/);
    expect(text).not.toContain("203.0.113.50");
    const body = JSON.parse(text);
    expect(body.devices).toEqual([
      expect.objectContaining({
        id: "session-here",
        isCurrent: true,
        device: { kind: "browser", browser: "Chrome", os: "Windows" },
      }),
    ]);
    expect(body.aiApps).toEqual([{ id: "app-1", name: "Notes helper" }]);
    expect(body.accessKeys).toEqual([
      { id: "key-1", name: "Report", emailAccountId: "mailbox-1" },
    ]);
  });

  it("reads by the signed-in person, never by an id from the browser", async () => {
    await GET(
      new NextRequest("http://localhost/api/user/devices?userId=user-2"),
      {} as never,
    );

    expect(prisma.session.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ userId: "user-1" }),
      }),
    );
    expect(prisma.emailAccount.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { userId: "user-1" } }),
    );
    expect(prisma.apiKey.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ userId: "user-1" }),
      }),
    );
  });
});

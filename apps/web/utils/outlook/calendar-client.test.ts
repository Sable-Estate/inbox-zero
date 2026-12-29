import type { CalendarConnection } from "@/generated/prisma/client";
import { Client } from "@microsoft/microsoft-graph-client";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createTestLogger } from "@/__tests__/helpers";
import { SafeError } from "@/utils/error";
import prisma from "@/utils/__mocks__/prisma";
import { requestMicrosoftToken } from "@/utils/outlook/oauth";
import {
  fetchMicrosoftCalendars,
  getCalendarClientWithRefresh,
} from "./calendar-client";

vi.mock("@microsoft/microsoft-graph-client", () => ({
  Client: {
    initWithMiddleware: vi.fn(),
  },
}));

vi.mock("@/utils/prisma");

vi.mock("@/utils/outlook/oauth", () => ({
  getMicrosoftGraphClientOptions: vi.fn(() => ({
    baseUrl: "http://localhost:4003/",
  })),
  getMicrosoftOauthAuthorizeUrl: vi.fn(
    () => "http://localhost:4003/oauth2/v2.0/authorize",
  ),
  requestMicrosoftToken: vi.fn(),
}));

vi.mock("@/env", () => ({
  env: {
    MICROSOFT_CLIENT_ID: "client-id",
    MICROSOFT_CLIENT_SECRET: "client-secret",
    NEXT_PUBLIC_BASE_URL: "http://localhost:3000",
  },
}));

const logger = createTestLogger();

describe("getCalendarClientWithRefresh", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    prisma.calendarConnection.findMany.mockResolvedValue([
      calendarConnection(),
    ]);
    prisma.calendarConnection.updateMany.mockResolvedValue({ count: 1 });
  });

  it("marks Microsoft calendar disconnected and throws a reconnect SafeError for invalid_grant", async () => {
    vi.mocked(requestMicrosoftToken).mockResolvedValue(
      tokenErrorResponse("invalid_grant: refresh token revoked"),
    );

    await expect(refreshExpiredCalendarClient()).rejects.toMatchObject({
      name: "SafeError",
      safeMessage:
        "Your Microsoft calendar authorization has expired. Please reconnect your calendar.",
    });

    expect(prisma.calendarConnection.updateMany).toHaveBeenCalledWith({
      where: {
        id: "connection-id",
        updatedAt: new Date("2026-09-01T00:00:00Z"),
        isConnected: true,
      },
      data: { isConnected: false },
    });
    expect(Client.initWithMiddleware).not.toHaveBeenCalled();
  });

  it("marks Microsoft calendar disconnected and throws a reconnect SafeError for AADSTS reauth failures", async () => {
    vi.mocked(requestMicrosoftToken).mockResolvedValue(
      tokenErrorResponse(
        "AADSTS50173: The provided grant has expired due to it being revoked.",
      ),
    );

    await expect(refreshExpiredCalendarClient()).rejects.toBeInstanceOf(
      SafeError,
    );

    expect(prisma.calendarConnection.updateMany).toHaveBeenCalledWith({
      where: {
        id: "connection-id",
        updatedAt: new Date("2026-09-01T00:00:00Z"),
        isConnected: true,
      },
      data: { isConnected: false },
    });
  });

  it("does not disconnect other accounts or credentials replaced by a reconnect", async () => {
    prisma.calendarConnection.findMany.mockResolvedValue([
      calendarConnection({
        id: "other-connection",
        accessToken: "other-access",
        refreshToken: "other-refresh",
      }),
      calendarConnection({
        id: "connection-id",
        accessToken: "new-access",
        refreshToken: "refresh-token",
      }),
    ]);
    vi.mocked(requestMicrosoftToken).mockResolvedValue(
      tokenErrorResponse("invalid_grant"),
    );
    await expect(refreshExpiredCalendarClient()).rejects.toBeInstanceOf(
      SafeError,
    );
    expect(prisma.calendarConnection.updateMany).not.toHaveBeenCalled();
  });

  it("preserves the reconnect error when the disconnect write fails", async () => {
    vi.mocked(requestMicrosoftToken).mockResolvedValue(
      tokenErrorResponse("invalid_grant"),
    );
    prisma.calendarConnection.updateMany.mockRejectedValueOnce(
      new Error("database unavailable"),
    );
    await expect(refreshExpiredCalendarClient()).rejects.toBeInstanceOf(
      SafeError,
    );
  });

  it("preserves the reconnect error when a concurrent update wins", async () => {
    vi.mocked(requestMicrosoftToken).mockResolvedValue(
      tokenErrorResponse("invalid_grant"),
    );
    prisma.calendarConnection.updateMany.mockResolvedValueOnce({ count: 0 });
    await expect(refreshExpiredCalendarClient()).rejects.toBeInstanceOf(
      SafeError,
    );
    expect(prisma.calendarConnection.update).not.toHaveBeenCalled();
  });

  it("recognizes the OAuth error code when the description has no code", async () => {
    vi.mocked(requestMicrosoftToken).mockResolvedValue(
      new Response(
        JSON.stringify({
          error: "invalid_grant",
          error_description: "The refresh token has expired.",
        }),
        { status: 400 },
      ),
    );
    await expect(refreshExpiredCalendarClient()).rejects.toBeInstanceOf(
      SafeError,
    );
    expect(prisma.calendarConnection.updateMany).toHaveBeenCalledTimes(1);
  });

  it("preserves the reconnect error when reading connections fails", async () => {
    vi.mocked(requestMicrosoftToken).mockResolvedValue(
      tokenErrorResponse("invalid_grant"),
    );
    prisma.calendarConnection.findMany.mockRejectedValueOnce(
      new Error("database unavailable"),
    );
    await expect(refreshExpiredCalendarClient()).rejects.toBeInstanceOf(
      SafeError,
    );
  });

  it("rethrows non-reauth token refresh failures without disconnecting the calendar", async () => {
    vi.mocked(requestMicrosoftToken).mockResolvedValue(
      tokenErrorResponse("temporarily_unavailable"),
    );

    await expect(refreshExpiredCalendarClient()).rejects.toThrow(
      "temporarily_unavailable",
    );

    expect(prisma.calendarConnection.findMany).not.toHaveBeenCalled();
    expect(prisma.calendarConnection.updateMany).not.toHaveBeenCalled();
  });

  it("two Microsoft calendars on one mailbox keep their own tokens", async () => {
    prisma.calendarConnection.findFirst.mockResolvedValue(
      calendarConnection({ id: "conn-2" }),
    );
    vi.mocked(requestMicrosoftToken).mockResolvedValue(
      new Response(
        JSON.stringify({
          access_token: "new-access",
          refresh_token: "new-refresh",
          expires_in: 3600,
        }),
        { status: 200 },
      ),
    );

    await getCalendarClientWithRefresh({
      accessToken: "old-access",
      refreshToken: "refresh-2",
      expiresAt: null,
      emailAccountId: "email-account-id",
      connectionId: "conn-2",
      logger,
    });

    // The row is found by its id, not by mailbox and provider alone, so the
    // second calendar's new tokens are not offered to the first.
    expect(prisma.calendarConnection.findFirst).toHaveBeenCalledWith({
      where: { id: "conn-2" },
      select: { id: true },
    });
    expect(prisma.calendarConnection.updateMany).toHaveBeenCalledWith({
      where: { id: "conn-2", expiresAt: null },
      data: {
        accessToken: "new-access",
        refreshToken: "new-refresh",
        expiresAt: expect.any(Date),
      },
    });
  });

  it("without a connection id it falls back to mailbox and provider", async () => {
    prisma.calendarConnection.findFirst.mockResolvedValue(
      calendarConnection({ id: "conn-1" }),
    );
    vi.mocked(requestMicrosoftToken).mockResolvedValue(
      new Response(
        JSON.stringify({
          access_token: "new-access",
          refresh_token: "new-refresh",
          expires_in: 3600,
        }),
        { status: 200 },
      ),
    );

    await getCalendarClientWithRefresh({
      accessToken: "old-access",
      refreshToken: "refresh-1",
      expiresAt: null,
      emailAccountId: "email-account-id",
      logger,
    });

    expect(prisma.calendarConnection.findFirst).toHaveBeenCalledWith({
      where: { emailAccountId: "email-account-id", provider: "microsoft" },
      select: { id: true },
    });
  });
});

function refreshExpiredCalendarClient() {
  return getCalendarClientWithRefresh({
    accessToken: "stale-access-token",
    refreshToken: "refresh-token",
    expiresAt: Date.now() - 1000,
    emailAccountId: "email-account-id",
    logger,
  });
}

function tokenErrorResponse(errorDescription: string) {
  return new Response(JSON.stringify({ error_description: errorDescription }), {
    status: 400,
  });
}

function calendarConnection(
  overrides: Partial<CalendarConnection> = {},
): CalendarConnection {
  return {
    id: "connection-id",
    emailAccountId: "email-account-id",
    provider: "microsoft",
    email: "calendar@example.com",
    accessToken: "stale-access-token",
    refreshToken: "refresh-token",
    expiresAt: null,
    isConnected: true,
    createdAt: new Date("2026-09-01T00:00:00Z"),
    updatedAt: new Date("2026-09-01T00:00:00Z"),
    ...overrides,
  };
}

function graphClient(
  pages: Array<{ value: unknown[]; "@odata.nextLink"?: string }>,
) {
  const calls: string[] = [];
  let i = 0;
  const api = (path: string) => {
    calls.push(path);
    const builder: any = {
      select: () => builder,
      top: () => builder,
      get: async () => {
        const page = pages[i++];
        if (!page) throw new Error("unexpected extra page");
        return page;
      },
    };
    return builder;
  };
  return { client: { api } as never, calls };
}

describe("fetchMicrosoftCalendars", () => {
  it("reads the list to its last page, following a Graph next link", async () => {
    const next = "https://graph.microsoft.com/v1.0/me/calendars?$skiptoken=1";
    const { client, calls } = graphClient([
      { value: [{ id: "a" }], "@odata.nextLink": next },
      { value: [{ id: "b" }] },
    ]);
    const out = await fetchMicrosoftCalendars(client, logger);
    expect(out.map((c) => c.id)).toEqual(["a", "b"]);
    expect(calls).toEqual(["/me/calendars", next]);
  });

  it("does not follow a next link to another host or another path", async () => {
    for (const next of [
      "https://attacker.example.invalid/me/calendars",
      "https://graph.microsoft.com/v1.0/me/messages",
    ]) {
      const { client, calls } = graphClient([
        { value: [{ id: "a" }], "@odata.nextLink": next },
      ]);
      const out = await fetchMicrosoftCalendars(client, logger);
      expect(out.map((c) => c.id)).toEqual(["a"]);
      expect(calls).toEqual(["/me/calendars"]);
    }
  });

  it("throws when a later page fails, so the list counts as unknown", async () => {
    const { client } = graphClient([
      {
        value: [{ id: "a" }],
        "@odata.nextLink":
          "https://graph.microsoft.com/v1.0/me/calendars?$skiptoken=1",
      },
    ]);
    await expect(fetchMicrosoftCalendars(client, logger)).rejects.toThrow(
      "Failed to fetch calendars",
    );
  });
});

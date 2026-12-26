import { NextRequest, type NextResponse } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { parseSignedOAuthState } from "@/utils/oauth/state";

const {
  mockAuthState,
  mockGetLinkingOAuth2Url,
  mockHasActiveAccountLinkingUser,
  mockFindReconnectTarget,
  mockFindAccount,
} = vi.hoisted(() => ({
  mockAuthState: { userId: "user-1" } as { userId: string; emailOtp?: boolean },
  mockGetLinkingOAuth2Url: vi.fn(
    () => "https://login.microsoftonline.com/authorize?prompt=consent",
  ),
  mockHasActiveAccountLinkingUser: vi.fn(),
  mockFindReconnectTarget: vi.fn(),
  mockFindAccount: vi.fn(),
}));
vi.mock("@/utils/prisma", () => ({
  default: { emailAccount: { findUnique: mockFindAccount } },
}));

vi.mock("@/env", () => ({
  env: {
    AUTH_SECRET: "test-auth-secret",
    NEXT_PUBLIC_BASE_URL: "http://localhost:3000",
  },
}));

vi.mock("@/utils/middleware", async () => {
  const { createWithAuthTestMiddleware } = await vi.importActual<
    typeof import("@/__tests__/helpers")
  >("@/__tests__/helpers");

  return createWithAuthTestMiddleware({ auth: mockAuthState });
});

vi.mock("@/utils/outlook/client", () => ({
  getLinkingOAuth2Url: mockGetLinkingOAuth2Url,
}));

vi.mock("@/utils/oauth/account-linking", () => ({
  hasActiveAccountLinkingUser: mockHasActiveAccountLinkingUser,
}));

vi.mock("@/utils/oauth/reconnect-target", () => ({
  findReconnectTarget: mockFindReconnectTarget,
}));

import { GET } from "./route";

describe("outlook linking auth-url route", () => {
  const createRequest = (cookie?: string) =>
    new NextRequest("http://localhost:3000/api/outlook/linking/auth-url", {
      headers: cookie ? { cookie } : undefined,
    });

  beforeEach(() => {
    vi.clearAllMocks();
    mockAuthState.emailOtp = undefined;
    mockHasActiveAccountLinkingUser.mockResolvedValue(true);
  });

  it("returns an auth URL for a provider session", async () => {
    const response = await GET(createRequest(), {} as never);

    expect(response.status).toBe(200);
    const body = (await response.json()) as { url: string };
    expect(body.url).toContain("https://login.microsoftonline.com/authorize");
    const state = new URL(body.url).searchParams.get("state");
    expect(response.cookies.get("outlook_linking_state")?.value).toBe(state);
    expect(parseSignedOAuthState(state!)).toMatchObject({
      type: "account-linking",
      provider: "microsoft",
      userId: "user-1",
    });
  });

  it("lets an email code session start mailbox linking", async () => {
    mockAuthState.emailOtp = true;

    const response = await GET(createRequest(), {} as never);

    expect(response.status).toBe(200);
    expect(mockGetLinkingOAuth2Url).toHaveBeenCalled();
  });

  it("Microsoft consent error: next try asks the required only", async () => {
    const first = await GET(createRequest(), {} as never);
    expect(first.status).toBe(200);
    expect(mockGetLinkingOAuth2Url).toHaveBeenLastCalledWith(
      expect.objectContaining({ requiredOnly: false }),
    );

    const retry = await GET(
      createRequest("outlook_consent_error=1"),
      {} as never,
    );
    expect(retry.status).toBe(200);
    expect(mockGetLinkingOAuth2Url).toHaveBeenLastCalledWith(
      expect.objectContaining({ requiredOnly: true }),
    );
    // used once
    expect(
      (retry as NextResponse).cookies.get("outlook_consent_error")?.value ?? "",
    ).toBe("");
  });

  it("a reconnect that holds the contacts permission keeps asking for it", async () => {
    mockFindReconnectTarget.mockResolvedValue({
      id: "ea-1",
      email: "a@example.invalid",
    });
    const request = () =>
      new NextRequest(
        "http://localhost:3000/api/outlook/linking/auth-url?emailAccountId=ea-1",
        { headers: { cookie: "outlook_consent_error=1" } },
      );
    mockFindAccount.mockResolvedValue({
      account: { scope: "Mail.ReadWrite Contacts.Read" },
    });
    await GET(request(), {} as never);
    expect(mockGetLinkingOAuth2Url).toHaveBeenLastCalledWith(
      expect.objectContaining({ requiredOnly: false }),
    );
    // nothing to lose: the required ones only
    mockFindAccount.mockResolvedValue({ account: { scope: "Mail.ReadWrite" } });
    await GET(request(), {} as never);
    expect(mockGetLinkingOAuth2Url).toHaveBeenLastCalledWith(
      expect.objectContaining({ requiredOnly: true }),
    );
  });
});

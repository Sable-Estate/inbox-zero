/** @vitest-environment jsdom */

import React from "react";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

(globalThis as { React?: typeof React }).React = React;

const { mockGetPdsConfig } = vi.hoisted(() => ({ mockGetPdsConfig: vi.fn() }));

vi.mock("@/utils/mcp/pds", () => ({ getPdsConfig: mockGetPdsConfig }));
vi.mock("@/utils/app-review-demo", () => ({
  shouldShowMcpReviewSignIn: () => false,
}));
vi.mock("@/env", () => ({
  env: {
    NEXT_PUBLIC_BYPASS_PREMIUM_CHECKS: true,
    NEXT_PUBLIC_SELF_HOSTED_LOGIN_FOOTER_TEXT: "none",
  },
}));
const { mockAuth, mockCookies, mockSignInLog, mockRedirect } = vi.hoisted(
  () => ({
    mockAuth: vi.fn(),
    mockCookies: vi.fn(),
    mockSignInLog: vi.fn(),
    mockRedirect: vi.fn(),
  }),
);
vi.mock("@/utils/prisma", () => ({
  default: { signInLog: { findFirst: mockSignInLog } },
}));
vi.mock("@/utils/auth", () => ({ auth: mockAuth }));
vi.mock("next/headers", () => ({
  cookies: vi.fn().mockImplementation(async () => ({
    get: () => ({ value: "token" }),
    getAll: mockCookies,
  })),
}));
vi.mock("next/navigation", () => ({ redirect: mockRedirect }));
vi.mock("next/dynamic", () => ({ default: () => () => null }));
vi.mock("@/app/(landing)/login/LoginForm", () => ({
  LoginForm: ({ showRavenDrive }: { showRavenDrive?: boolean }) => (
    <div data-testid="form" data-drive={String(Boolean(showRavenDrive))} />
  ),
}));
vi.mock("@/utils/oauth/login-providers", () => ({
  getEnabledLoginProviders: () => new Set(["google"]),
}));
vi.mock("@/utils/gmail/oauth", () => ({
  isGoogleOauthEmulationEnabled: () => false,
}));

import { SIGNED_OUT_ELSEWHERE_COOKIE } from "@/utils/config";
import { hashSessionToken } from "@/utils/devices/session-hash";
import LoginPage from "@/app/(landing)/login/page";
import LoginOptionsPage from "@/app/(landing)/login/options/page";

describe("sign-in pages and the drive row", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockAuth.mockResolvedValue(null);
    mockCookies.mockReturnValue([]);
    mockSignInLog.mockResolvedValue(null);
    mockGetPdsConfig.mockReturnValue(null);
  });
  afterEach(cleanup);

  it.each([
    ["server without a drive: no row on both pages", null, "false"],
    ["server with a drive: row on both pages", { domainId: "d" }, "true"],
  ])("%s", async (_name, config, expected) => {
    mockGetPdsConfig.mockReturnValue(config);

    render(await LoginPage({ searchParams: Promise.resolve({}) }));
    expect(screen.getByTestId("form").getAttribute("data-drive")).toBe(
      expected,
    );
    cleanup();

    render(await LoginOptionsPage({ searchParams: Promise.resolve({}) }));
    expect(screen.getByTestId("form").getAttribute("data-drive")).toBe(
      expected,
    );
  });

  it("shows the sign-in form within about 2 seconds when the database hangs", async () => {
    vi.useFakeTimers();
    try {
      mockAuth.mockReturnValue(new Promise(() => {}));
      const page = LoginPage({ searchParams: Promise.resolve({}) });
      await vi.advanceTimersByTimeAsync(2001);

      render(await page);
      expect(screen.getByTestId("form")).toBeTruthy();
    } finally {
      vi.useRealTimers();
    }
  });

  describe("a device that was signed out elsewhere", () => {
    const token = "sign-in-token";
    const hash = hashSessionToken(token);

    it("goes to /logout with the marker cookie", async () => {
      mockCookies.mockReturnValue([
        { name: SIGNED_OUT_ELSEWHERE_COOKIE, value: hash },
        { name: "better-auth.session_token", value: `${token}.signature` },
      ]);
      await LoginPage({ searchParams: Promise.resolve({}) });
      expect(mockRedirect).toHaveBeenCalledWith("/logout");
    });

    it("goes to /logout with a row in the sign-in log", async () => {
      mockCookies.mockReturnValue([
        { name: "better-auth.session_token", value: `${token}.signature` },
      ]);
      mockSignInLog.mockResolvedValue({ id: "log-1" });
      await LoginPage({ searchParams: Promise.resolve({}) });
      expect(mockSignInLog).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { sessionHash: hash, event: "SIGNED_OUT_ELSEWHERE" },
        }),
      );
      expect(mockRedirect).toHaveBeenCalledWith("/logout");
    });

    it("shows the form within about 2 seconds when the sign-in log never answers", async () => {
      vi.useFakeTimers();
      try {
        mockCookies.mockReturnValue([
          { name: "better-auth.session_token", value: `${token}.signature` },
        ]);
        mockSignInLog.mockReturnValue(new Promise(() => {}));
        const page = LoginPage({ searchParams: Promise.resolve({}) });
        await vi.advanceTimersByTimeAsync(2001);

        render(await page);
        expect(screen.getByTestId("form")).toBeTruthy();
        expect(mockRedirect).not.toHaveBeenCalled();
      } finally {
        vi.useRealTimers();
      }
    });
  });
});

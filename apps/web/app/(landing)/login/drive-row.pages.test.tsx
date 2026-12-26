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
const { mockAuth } = vi.hoisted(() => ({ mockAuth: vi.fn() }));
vi.mock("@/utils/auth", () => ({ auth: mockAuth }));
vi.mock("next/headers", () => ({
  cookies: vi
    .fn()
    .mockResolvedValue({ get: () => ({ value: "token" }), getAll: () => [] }),
}));
vi.mock("next/navigation", () => ({ redirect: vi.fn() }));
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

import LoginPage from "@/app/(landing)/login/page";
import LoginOptionsPage from "@/app/(landing)/login/options/page";

describe("sign-in pages and the drive row", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockAuth.mockResolvedValue(null);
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
});

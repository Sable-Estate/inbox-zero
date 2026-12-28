/** @vitest-environment jsdom */

import React from "react";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

(globalThis as { React?: typeof React }).React = React;

const { mockCookies, mockSignInLog, mockRedirect, sessions } = vi.hoisted(
  () => ({
    mockCookies: vi.fn(),
    mockSignInLog: vi.fn(),
    mockRedirect: vi.fn(),
    sessions: {
      cookieCopy: null as null | { user: { id: string } },
      database: null as null | { user: { id: string } },
    },
  }),
);

vi.mock("@/utils/mcp/pds", () => ({ getPdsConfig: () => null }));
vi.mock("@/utils/app-review-demo", () => ({
  shouldShowMcpReviewSignIn: () => false,
}));
vi.mock("@/env", () => ({
  env: {
    NEXT_PUBLIC_BYPASS_PREMIUM_CHECKS: true,
    NEXT_PUBLIC_SELF_HOSTED_LOGIN_FOOTER_TEXT: "none",
  },
}));
vi.mock("@/utils/prisma", () => ({
  default: { signInLog: { findFirst: mockSignInLog } },
}));
vi.mock("@/utils/auth", () => ({
  auth: (_headers: unknown, options?: { writeCookies?: boolean }) =>
    Promise.resolve(
      options?.writeCookies === false ? sessions.database : sessions.cookieCopy,
    ),
}));
vi.mock("next/headers", () => ({
  cookies: vi.fn().mockImplementation(async () => ({
    get: () => ({ value: "token" }),
    getAll: mockCookies,
  })),
}));
vi.mock("next/navigation", () => ({ redirect: mockRedirect }));
vi.mock("next/dynamic", () => ({ default: () => () => null }));
vi.mock("@/app/(landing)/login/LoginForm", () => ({
  LoginForm: () => <div data-testid="form" />,
}));
vi.mock("@/app/(landing)/login/email/EmailOtpForm", () => ({
  EmailOtpForm: () => <div data-testid="form" />,
}));
vi.mock("@/utils/oauth/login-providers", () => ({
  getEnabledLoginProviders: () => new Set(["google"]),
}));
vi.mock("@/utils/gmail/oauth", () => ({
  isGoogleOauthEmulationEnabled: () => false,
}));

import LoginPage from "@/app/(landing)/login/page";
import LoginEmailPage from "@/app/(landing)/login/email/page";
import LoginOptionsPage from "@/app/(landing)/login/options/page";

const ravenNext = `/raven/continue?state=${"s".repeat(43)}&code_challenge=${"c".repeat(43)}`;
const signedIn = { user: { id: "user_1" } };

const pages: [string, (next?: string) => Promise<React.JSX.Element>][] = [
  [
    "login",
    (next) =>
      LoginPage({
        searchParams: Promise.resolve(next ? { next } : {}),
      }),
  ],
  [
    "login/email",
    (next) => LoginEmailPage({ searchParams: Promise.resolve({ next }) }),
  ],
  [
    "login/options",
    (next) => LoginOptionsPage({ searchParams: Promise.resolve({ next }) }),
  ],
];

describe("the Raven hand-off through the sign-in pages", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    sessions.cookieCopy = null;
    sessions.database = null;
    mockCookies.mockReturnValue([]);
    mockSignInLog.mockResolvedValue(null);
  });
  afterEach(cleanup);

  it.each(
    pages,
  )("%s sends a signed-in person on to the hand-off", async (_name, renderPage) => {
    sessions.cookieCopy = signedIn;
    sessions.database = signedIn;
    render(await renderPage(ravenNext));
    expect(mockRedirect).toHaveBeenCalledWith(ravenNext);
  });

  it.each(
    pages,
  )("%s does not loop an ended session with a fresh cookie copy", async (_name, renderPage) => {
    sessions.cookieCopy = signedIn;
    sessions.database = null;
    render(await renderPage(ravenNext));
    expect(mockRedirect).not.toHaveBeenCalled();
    expect(screen.getByTestId("form")).toBeTruthy();
  });

  it.each(
    pages,
  )("%s keeps every other next as today", async (_name, renderPage) => {
    sessions.cookieCopy = signedIn;
    sessions.database = null;
    render(await renderPage("/settings/profile"));
    expect(mockRedirect).toHaveBeenCalledWith("/settings/profile");
  });

  it.each(
    pages,
  )("%s with no next lands on the welcome path", async (_name, renderPage) => {
    sessions.cookieCopy = signedIn;
    render(await renderPage());
    expect(mockRedirect).toHaveBeenCalledWith("/welcome-redirect");
  });

  it.each(
    pages,
  )("%s keeps an outside address out", async (_name, renderPage) => {
    sessions.cookieCopy = signedIn;
    render(await renderPage("https://outside.example.test/x"));
    expect(mockRedirect).toHaveBeenCalledWith("/welcome-redirect");
  });

  it("login keeps the address through /logout when signed out elsewhere", async () => {
    mockSignInLog.mockResolvedValue({ id: "log-1" });
    mockCookies.mockReturnValue([
      {
        name: "better-auth.session_token",
        value: "token.signature",
      },
    ]);
    await LoginPage({ searchParams: Promise.resolve({ next: ravenNext }) });
    expect(mockRedirect).toHaveBeenCalledWith(
      `/logout?next=${encodeURIComponent(ravenNext)}`,
    );
  });

  it("login goes to plain /logout for every other next when signed out elsewhere", async () => {
    mockSignInLog.mockResolvedValue({ id: "log-1" });
    mockCookies.mockReturnValue([
      { name: "better-auth.session_token", value: "token.signature" },
    ]);
    await LoginPage({
      searchParams: Promise.resolve({ next: "/settings/profile" }),
    });
    expect(mockRedirect).toHaveBeenCalledWith("/logout");
  });

  it("login never sends a session that only ran out to /logout", async () => {
    sessions.cookieCopy = signedIn;
    sessions.database = null;
    render(
      await LoginPage({ searchParams: Promise.resolve({ next: ravenNext }) }),
    );
    expect(mockRedirect).not.toHaveBeenCalled();
    expect(screen.getByTestId("form")).toBeTruthy();
  });
});

/** @vitest-environment jsdom */

import React from "react";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mockUseSearchParams = vi.fn();
const mockSignInWithSocialRedirect = vi.fn();
const mockSignInSocial = vi.fn();
const mockToastError = vi.fn();
const mockPosthogCapture = vi.fn();

(globalThis as { React?: typeof React }).React = React;

vi.mock("next/navigation", () => ({
  useSearchParams: () => mockUseSearchParams(),
}));

vi.mock("next/image", () => ({
  default: ({
    unoptimized: _unoptimized,
    ...props
  }: React.ImgHTMLAttributes<HTMLImageElement> & { unoptimized?: boolean }) => (
    // biome-ignore lint/performance/noImgElement: test-only mock
    <img
      {...props}
      alt={props.alt || ""}
      width={Number(props.width) || 1}
      height={Number(props.height) || 1}
    />
  ),
}));

vi.mock("@/utils/auth-client", () => ({
  signInWithSocialRedirect: (
    ...args: Parameters<typeof mockSignInWithSocialRedirect>
  ) => mockSignInWithSocialRedirect(...args),
  signIn: {
    social: (...args: Parameters<typeof mockSignInSocial>) =>
      mockSignInSocial(...args),
  },
}));

vi.mock("@/components/Toast", () => ({
  toastError: (...args: Parameters<typeof mockToastError>) =>
    mockToastError(...args),
}));

vi.mock("posthog-js/react", () => ({
  usePostHog: () => ({ capture: mockPosthogCapture }),
}));

vi.mock("@/utils/redirect", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/utils/redirect")>();
  return {
    ...actual,
    redirectToSafeUrl: vi.fn(),
  };
});

import { LoginForm } from "@/app/(landing)/login/LoginForm";

describe("LoginForm", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockUseSearchParams.mockReturnValue({
      get: () => null,
    });
  });

  afterEach(() => {
    cleanup();
    window.inboxZeroDesktop = undefined;
  });

  it("keeps secondary options off the main login page", () => {
    render(
      <LoginForm
        enabledProviders={["google", "microsoft", "apple", "sso"]}
        useGoogleOauthEmulator
      />,
    );

    expect(
      screen.getAllByRole("button").map((button) => button.textContent),
    ).toEqual(["Sign in with Google", "Sign in with Microsoft"]);
  });

  it("starts Apple sign-in directly when no primary provider is configured", async () => {
    mockSignInSocial.mockResolvedValue(undefined);

    render(<LoginForm enabledProviders={["apple"]} useGoogleOauthEmulator />);

    fireEvent.click(
      screen.getByRole("button", { name: /continue with apple/i }),
    );

    await waitFor(() => {
      expect(mockSignInSocial).toHaveBeenCalledWith({
        provider: "apple",
        callbackURL: "/connect-mailbox?next=%2Fwelcome-redirect",
        errorCallbackURL: "/login/error",
      });
    });
  });

  it("preserves next path for Apple sign-in", async () => {
    mockUseSearchParams.mockReturnValue({
      get: (key: string) =>
        key === "next" ? "/organizations/invitations/invite_123/accept" : null,
    });
    mockSignInSocial.mockResolvedValue(undefined);

    render(
      <LoginForm
        enabledProviders={["apple"]}
        useGoogleOauthEmulator
        otherOptions
      />,
    );

    fireEvent.click(
      screen.getByRole("button", { name: /continue with apple/i }),
    );

    await waitFor(() => {
      expect(mockSignInSocial).toHaveBeenCalledWith({
        provider: "apple",
        callbackURL:
          "/connect-mailbox?next=%2Forganizations%2Finvitations%2Finvite_123%2Faccept",
        errorCallbackURL: "/login/error?reason=org_invite",
      });
    });
  });

  it("returns Apple straight to the Raven hand-off, not through connect-mailbox", async () => {
    const ravenNext = `/raven/continue?state=${"s".repeat(43)}&code_challenge=${"c".repeat(43)}`;
    mockUseSearchParams.mockReturnValue({
      get: (key: string) => (key === "next" ? ravenNext : null),
    });
    mockSignInSocial.mockResolvedValue(undefined);

    render(
      <LoginForm
        enabledProviders={["apple"]}
        useGoogleOauthEmulator
        otherOptions
      />,
    );

    fireEvent.click(
      screen.getByRole("button", { name: /continue with apple/i }),
    );

    await waitFor(() => {
      expect(mockSignInSocial).toHaveBeenCalledWith({
        provider: "apple",
        callbackURL: ravenNext,
        errorCallbackURL: "/login/error",
      });
    });
  });

  it("keeps an outside address out of Apple's callback, as today", async () => {
    mockUseSearchParams.mockReturnValue({
      get: (key: string) =>
        key === "next" ? "https://outside.example.test/x" : null,
    });
    mockSignInSocial.mockResolvedValue(undefined);

    render(
      <LoginForm
        enabledProviders={["apple"]}
        useGoogleOauthEmulator
        otherOptions
      />,
    );

    fireEvent.click(
      screen.getByRole("button", { name: /continue with apple/i }),
    );

    await waitFor(() => {
      expect(mockSignInSocial).toHaveBeenCalledWith({
        provider: "apple",
        callbackURL: "/connect-mailbox?next=%2Fwelcome-redirect",
        errorCallbackURL: "/login/error",
      });
    });
  });

  it("keeps the Raven hand-off address for Google and Microsoft sign-in", async () => {
    const ravenNext = `/raven/continue?state=${"s".repeat(43)}&code_challenge=${"c".repeat(43)}`;
    mockUseSearchParams.mockReturnValue({
      get: (key: string) => (key === "next" ? ravenNext : null),
    });
    mockSignInSocial.mockResolvedValue(undefined);

    render(
      <LoginForm
        enabledProviders={["google", "microsoft"]}
        useGoogleOauthEmulator={false}
      />,
    );

    fireEvent.click(
      screen.getByRole("button", { name: /sign in with google/i }),
    );
    await waitFor(() => {
      expect(mockSignInSocial).toHaveBeenCalledWith({
        provider: "google",
        callbackURL: ravenNext,
        errorCallbackURL: "/login/error",
      });
    });

    fireEvent.click(
      screen.getByRole("button", { name: /sign in with microsoft/i }),
    );
    await waitFor(() => {
      expect(mockSignInSocial).toHaveBeenCalledWith({
        provider: "microsoft",
        callbackURL: ravenNext,
        errorCallbackURL: "/login/error",
      });
    });
  });

  it("keeps the Raven hand-off address in the email code and company sign-in links", () => {
    const ravenNext = `/raven/continue?state=${"s".repeat(43)}&code_challenge=${"c".repeat(43)}`;
    mockUseSearchParams.mockReturnValue({
      get: (key: string) => (key === "next" ? ravenNext : null),
    });

    render(
      <LoginForm
        enabledProviders={["apple", "sso"]}
        useGoogleOauthEmulator
        otherOptions
      />,
    );

    expect(
      screen
        .getByRole("link", { name: /email code \(existing accounts\)/i })
        .getAttribute("href"),
    ).toBe(`/login/email?next=${encodeURIComponent(ravenNext)}`);
    expect(
      screen
        .getByRole("link", { name: /continue with sso/i })
        .getAttribute("href"),
    ).toBe(`/login/sso?next=${encodeURIComponent(ravenNext)}`);
  });

  it("shows a stable message for Safari network failures during Microsoft sign-in", async () => {
    mockSignInSocial.mockRejectedValue(new Error("Load failed"));

    render(
      <LoginForm enabledProviders={["microsoft"]} useGoogleOauthEmulator />,
    );

    fireEvent.click(
      screen.getByRole("button", { name: /sign in with microsoft/i }),
    );

    await waitFor(() => {
      expect(mockToastError).toHaveBeenCalledWith({
        title: "Error signing in with Microsoft",
        description:
          "Could not start sign-in. Please check that this app is opened from its configured public URL, then try again.",
      });
    });
  });

  it("starts desktop system-browser auth instead of in-window OAuth", async () => {
    const startAuth = vi.fn().mockResolvedValue(undefined);
    window.inboxZeroDesktop = { startAuth };

    render(
      <LoginForm
        enabledProviders={["google"]}
        useGoogleOauthEmulator={false}
      />,
    );

    fireEvent.click(
      screen.getByRole("button", { name: /sign in with google/i }),
    );

    await waitFor(() => {
      expect(startAuth).toHaveBeenCalledWith("google", {
        callbackPath: "/welcome-redirect",
      });
    });
    expect(mockSignInSocial).not.toHaveBeenCalled();
    expect(mockSignInWithSocialRedirect).not.toHaveBeenCalled();
  });

  it("starts desktop auth even when the Google OAuth emulator is enabled", async () => {
    const startAuth = vi.fn().mockResolvedValue(undefined);
    window.inboxZeroDesktop = { startAuth };

    render(<LoginForm enabledProviders={["google"]} useGoogleOauthEmulator />);

    fireEvent.click(
      screen.getByRole("button", { name: /sign in with google/i }),
    );

    await waitFor(() => {
      expect(startAuth).toHaveBeenCalledWith("google", {
        callbackPath: "/welcome-redirect",
      });
    });
    expect(mockSignInWithSocialRedirect).not.toHaveBeenCalled();
  });

  it("passes Apple's connect-mailbox callback through desktop auth", async () => {
    const startAuth = vi.fn().mockResolvedValue(undefined);
    window.inboxZeroDesktop = { startAuth };

    render(
      <LoginForm
        enabledProviders={["apple"]}
        useGoogleOauthEmulator
        otherOptions
      />,
    );

    fireEvent.click(
      screen.getByRole("button", { name: /continue with apple/i }),
    );

    await waitFor(() => {
      expect(startAuth).toHaveBeenCalledWith("apple", {
        callbackPath: "/connect-mailbox?next=%2Fwelcome-redirect",
      });
    });
    expect(mockSignInSocial).not.toHaveBeenCalled();
  });

  it("renders the reviewer sign-in link with the OAuth next path when enabled", () => {
    const oauthNext =
      "/api/auth/oauth2/authorize?client_id=test&scope=mcp%3Aread";
    mockUseSearchParams.mockReturnValue({
      get: (key: string) => (key === "next" ? oauthNext : null),
    });

    render(
      <LoginForm
        enabledProviders={["google", "microsoft"]}
        useGoogleOauthEmulator={false}
        showReviewSignIn
      />,
    );

    const link = screen.getByRole("link", {
      name: /reviewer sign in \(email & password\)/i,
    });
    expect(link.getAttribute("href")).toBe(
      `/app-review/sign-in?next=${encodeURIComponent(oauthNext)}`,
    );
  });

  describe("Raven Drive choice", () => {
    const readCookie = () =>
      document.cookie
        .split("; ")
        .find((cookie) => cookie.startsWith("raven_drive_choice="));

    beforeEach(() => {
      document.cookie = "raven_drive_choice=; Max-Age=0; Path=/";
    });

    it("shows one switch, already on, only when the server has a drive", () => {
      const { unmount } = render(
        <LoginForm
          enabledProviders={["google"]}
          useGoogleOauthEmulator={false}
          showRavenDrive
        />,
      );
      const drive = screen.getByRole("switch", { name: "Raven Drive" });
      expect(drive.getAttribute("aria-checked")).toBe("true");
      expect(
        screen.getByText(
          "Your own space for files. You can change this later in Settings.",
        ),
      ).toBeTruthy();
      expect(readCookie()).toBeUndefined();
      unmount();

      render(
        <LoginForm
          enabledProviders={["google"]}
          useGoogleOauthEmulator={false}
        />,
      );
      expect(screen.queryByRole("switch")).toBeNull();
    });

    it("shows on the other-options page too", () => {
      render(
        <LoginForm
          enabledProviders={["google", "apple"]}
          useGoogleOauthEmulator={false}
          otherOptions
          showRavenDrive
        />,
      );
      expect(screen.getByRole("switch", { name: "Raven Drive" })).toBeTruthy();
    });

    it("off is stored as the cookie, on removes it again", () => {
      render(
        <LoginForm
          enabledProviders={["google"]}
          useGoogleOauthEmulator={false}
          showRavenDrive
        />,
      );
      const drive = screen.getByRole("switch", { name: "Raven Drive" });
      fireEvent.click(drive);
      expect(readCookie()).toBe("raven_drive_choice=off");
      fireEvent.click(drive);
      expect(readCookie()).toBeUndefined();
    });

    it("off, sign-in broken off, a second person signs up on the same browser with it on: gets a drive", () => {
      render(
        <LoginForm
          enabledProviders={["google"]}
          useGoogleOauthEmulator={false}
          showRavenDrive
        />,
      );
      fireEvent.click(screen.getByRole("switch", { name: "Raven Drive" }));
      expect(readCookie()).toBe("raven_drive_choice=off");
      cleanup(); // sign-in broken off; the cookie is still in the browser

      render(
        <LoginForm
          enabledProviders={["google"]}
          useGoogleOauthEmulator={false}
          showRavenDrive
        />,
      );
      expect(
        screen
          .getByRole("switch", { name: "Raven Drive" })
          .getAttribute("aria-checked"),
      ).toBe("true");
      expect(readCookie()).toBeUndefined();
    });

    it("a switch left off for over 15 minutes still sends off at the click", async () => {
      mockSignInSocial.mockImplementation(async () => {
        expect(readCookie()).toBe("raven_drive_choice=off");
      });
      render(
        <LoginForm
          enabledProviders={["google"]}
          useGoogleOauthEmulator={false}
          showRavenDrive
        />,
      );
      fireEvent.click(screen.getByRole("switch", { name: "Raven Drive" }));
      document.cookie = "raven_drive_choice=; Max-Age=0; Path=/"; // expired
      fireEvent.click(screen.getByRole("button", { name: /google/i }));
      await waitFor(() => expect(mockSignInSocial).toHaveBeenCalled());
    });

    it("an old off cookie never hides behind a switch that shows on", () => {
      document.cookie = "raven_drive_choice=off; Path=/";
      render(
        <LoginForm
          enabledProviders={["google"]}
          useGoogleOauthEmulator={false}
          showRavenDrive
        />,
      );
      expect(readCookie()).toBeUndefined();
    });

    it.each([
      ["google", /sign in with google/i],
      ["microsoft", /sign in with microsoft/i],
    ] as const)("each way in: %s starts with the cookie set", async (provider, name) => {
      mockSignInSocial.mockImplementation(async () => {
        expect(readCookie()).toBe("raven_drive_choice=off");
      });
      render(
        <LoginForm
          enabledProviders={["google", "microsoft"]}
          useGoogleOauthEmulator={false}
          showRavenDrive
        />,
      );
      fireEvent.click(screen.getByRole("switch", { name: "Raven Drive" }));
      fireEvent.click(screen.getByRole("button", { name }));
      await waitFor(() =>
        expect(mockSignInSocial).toHaveBeenCalledWith(
          expect.objectContaining({ provider }),
        ),
      );
    });

    it("each way in: Apple, company sign-in and the code by email keep the choice", () => {
      mockUseSearchParams.mockReturnValue({
        get: (key: string) => (key === "drive" ? "off" : null),
      });
      render(
        <LoginForm
          enabledProviders={["apple", "sso"]}
          useGoogleOauthEmulator={false}
          otherOptions
          showRavenDrive
        />,
      );
      expect(
        screen
          .getByRole("switch", { name: "Raven Drive" })
          .getAttribute("aria-checked"),
      ).toBe("false");
      expect(readCookie()).toBe("raven_drive_choice=off");
      expect(
        screen.getByRole("link", { name: "Back" }).getAttribute("href"),
      ).toContain("drive=off");
      fireEvent.click(screen.getByRole("button", { name: /apple/i }));
      expect(readCookie()).toBe("raven_drive_choice=off");
    });

    it("each way in: desktop sends the choice in the address, on and off", async () => {
      const startAuth = vi.fn().mockResolvedValue(undefined);
      window.inboxZeroDesktop = { startAuth };
      render(
        <LoginForm
          enabledProviders={["google"]}
          useGoogleOauthEmulator={false}
          showRavenDrive
        />,
      );
      fireEvent.click(screen.getByRole("button", { name: /google/i }));
      await waitFor(() =>
        expect(startAuth).toHaveBeenLastCalledWith("google", {
          callbackPath: "/welcome-redirect",
          ravenDrive: true,
        }),
      );

      fireEvent.click(screen.getByRole("switch", { name: "Raven Drive" }));
      fireEvent.click(screen.getByRole("button", { name: /google/i }));
      await waitFor(() =>
        expect(startAuth).toHaveBeenLastCalledWith("google", {
          callbackPath: "/welcome-redirect",
          ravenDrive: false,
        }),
      );
    });
  });
});

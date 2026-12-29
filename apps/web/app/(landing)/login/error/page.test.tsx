// @vitest-environment jsdom

import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import LogInErrorPage from "@/app/(landing)/login/error/page";

const { search } = vi.hoisted(() => ({ search: { value: "" } }));

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn() }),
  useSearchParams: () => new URLSearchParams(search.value),
}));
vi.mock("posthog-js/react", () => ({ usePostHog: () => undefined }));
vi.mock("@/utils/actions/email-account-cookie", () => ({}));
vi.mock("@/hooks/useUser", () => ({
  useUser: () => ({ data: null, isLoading: false, error: undefined }),
}));
vi.mock("@/components/layouts/ClientBasicLayout", () => ({
  ClientBasicLayout: ({ children }: { children: React.ReactNode }) => children,
}));
vi.mock("@/components/CrispChat", () => ({
  CrispChatLoggedOutVisible: () => null,
}));
vi.mock("@/utils/branding", () => ({
  BRAND_NAME: "Raven Elite",
  SUPPORT_EMAIL: "support@example.com",
}));

describe("login error page", () => {
  afterEach(cleanup);

  it("sends a person without an account to the normal sign-up", () => {
    search.value =
      "error=account_required&error_description=account_required&next=%2Fmcp%2Flogin";
    render(<LogInErrorPage />);

    expect(screen.getByText("Create your account first")).toBeTruthy();
    expect(
      screen.getByText(
        "You don't have a Raven Elite account yet. Sign up on this website, then connect your AI app again.",
      ),
    ).toBeTruthy();
    const links = screen.getAllByRole("link");
    expect(links).toHaveLength(1);
    expect(links[0].textContent).toBe("Sign up");
    expect(links[0].getAttribute("href")).toBe("/login");
  });

  it("keeps the login button for other errors", () => {
    search.value = "error=signup_not_allowed";
    render(<LogInErrorPage />);

    expect(screen.getByText("Sign-up Restricted")).toBeTruthy();
    expect(screen.getByRole("link").textContent).toBe("Log In");
  });
});

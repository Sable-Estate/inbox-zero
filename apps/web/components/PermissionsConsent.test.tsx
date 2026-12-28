// @vitest-environment jsdom

import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { PermissionsConsent } from "@/components/PermissionsConsent";

const mocks = vi.hoisted(() => ({ provider: "imap" }));

vi.mock("@/providers/EmailAccountProvider", () => ({
  useAccount: () => ({
    emailAccountId: "acc-1",
    emailAccount: { email: "me@example.test" },
    provider: mocks.provider,
    isLoading: false,
  }),
}));
vi.mock("@/app/(app)/accounts/ImapLinkDialog", () => ({
  ImapLinkDialog: () => null,
}));
vi.mock("@/components/Toast", () => ({ toastError: vi.fn() }));
vi.mock("@/utils/account-linking", () => ({ getAccountLinkingUrl: vi.fn() }));
vi.mock("@/utils/redirect", () => ({ redirectToSafeUrl: vi.fn() }));
vi.mock("@lingui/react/macro", () => ({
  Trans: ({ children }: { children: unknown }) => children,
  useLingui: () => ({
    t: (strings: TemplateStringsArray, ...values: unknown[]) =>
      strings.reduce(
        (acc, part, i) => acc + part + String(values[i] ?? ""),
        "",
      ),
  }),
}));

afterEach(cleanup);

describe("PermissionsConsent", () => {
  it("says the mail server no longer accepts the sign-in for IMAP", () => {
    mocks.provider = "imap";
    render(<PermissionsConsent />);
    expect(
      screen.getByText("This mailbox needs to be reconnected"),
    ).toBeTruthy();
    expect(
      screen.getByText(
        "The mail server no longer accepts the sign-in for this mailbox.",
      ),
    ).toBeTruthy();
    expect(screen.queryByText(/missing permissions/)).toBeNull();
  });

  it.each(["google", "microsoft"])("keeps the old text for %s", (provider) => {
    mocks.provider = provider;
    render(<PermissionsConsent />);
    expect(screen.getByText(/We are missing permissions/)).toBeTruthy();
    expect(screen.queryByText(/mail server no longer accepts/)).toBeNull();
  });
});

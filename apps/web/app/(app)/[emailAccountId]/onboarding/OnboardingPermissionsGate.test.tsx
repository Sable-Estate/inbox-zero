// @vitest-environment jsdom
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, it, vi } from "vitest";

vi.mock("@/hooks/useOrgAccess", () => ({
  useOrgAccess: () => ({ isAccountOwner: true }),
}));
vi.mock("@/providers/EmailAccountProvider", () => ({
  useAccount: () => ({ emailAccountId: "account-1" }),
}));
vi.mock("@/utils/actions/permissions", () => ({
  checkPermissionsAction: vi.fn(async () => ({ data: { missing: true } })),
}));
vi.mock("@/utils/permissions-check", () => ({
  needsPermissionsReconnect: () => true,
}));
vi.mock("@/components/PermissionsConsent", () => ({
  PermissionsConsent: () => <div>consent</div>,
}));
vi.mock("@/app/(app)/[emailAccountId]/onboarding/OnboardingWrapper", () => ({
  OnboardingWrapper: ({ children }: { children: React.ReactNode }) => (
    <div>{children}</div>
  ),
}));
vi.mock(
  "@/app/(app)/[emailAccountId]/onboarding/OnboardingCloseButton",
  () => ({
    OnboardingCloseButton: ({
      signupIntent,
    }: {
      signupIntent: string | null;
    }) => <button type="button">close:{String(signupIntent)}</button>,
  }),
);

import { OnboardingPermissionsGate } from "./OnboardingPermissionsGate";

afterEach(cleanup);

describe("OnboardingPermissionsGate", () => {
  it("closes the permission page with the intent the user signed up with", async () => {
    render(
      <OnboardingPermissionsGate signupIntent="MAIL_CLIENT">
        <div>step</div>
      </OnboardingPermissionsGate>,
    );
    await waitFor(() => screen.getByText("close:MAIL_CLIENT"));
  });
});

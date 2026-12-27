// @vitest-environment jsdom

import { cleanup, render, screen } from "@testing-library/react";
import { NuqsTestingAdapter } from "nuqs/adapters/testing";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("@lingui/react/macro", () => ({
  Trans: ({ children }: { children: unknown }) => children,
}));
vi.mock("@/providers/EmailAccountProvider", () => ({
  useAccount: () => ({ emailAccountId: "account-1" }),
}));
vi.mock("next/navigation", () => ({
  usePathname: () => "/account-1/cold-email-blocker",
  useSearchParams: () => new URLSearchParams(),
  useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
}));
vi.mock("next/link", () => ({
  default: ({ children, ...props }: React.ComponentProps<"a">) => (
    <a {...props}>{children}</a>
  ),
}));
vi.mock(
  "@/app/(app)/[emailAccountId]/cold-email-blocker/ColdEmailList",
  () => ({
    ColdEmailList: () => null,
  }),
);
vi.mock(
  "@/app/(app)/[emailAccountId]/cold-email-blocker/ColdEmailRejected",
  () => ({ ColdEmailRejected: () => null }),
);
vi.mock(
  "@/app/(app)/[emailAccountId]/cold-email-blocker/ColdEmailTest",
  () => ({
    ColdEmailTest: () => null,
  }),
);
import { ColdEmailContent } from "./ColdEmailContent";

afterEach(cleanup);

describe("cold email blocker on a phone", () => {
  it("lets the tabs wrap so Settings is not cut off", () => {
    render(
      <NuqsTestingAdapter>
        <ColdEmailContent />
      </NuqsTestingAdapter>,
    );
    const settings = screen.getByText("Settings");
    const row = settings.closest("div");
    expect(row?.className).toContain("flex-wrap");
    expect(row?.className).toContain("h-auto");
  });
});

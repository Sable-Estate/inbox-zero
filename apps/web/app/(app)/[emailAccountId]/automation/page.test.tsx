import type { ReactElement, ReactNode } from "react";
import { isValidElement } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  findRule: vi.fn(),
  redirect: vi.fn((url: string) => {
    throw new Error(`redirect:${url}`);
  }),
  cookieGet: vi.fn(),
}));

vi.mock("@/utils/prisma", () => ({
  default: { rule: { findFirst: mocks.findRule } },
}));
vi.mock("next/headers", () => ({
  cookies: async () => ({ get: mocks.cookieGet }),
}));
vi.mock("next/navigation", () => ({
  redirect: (url: string) => mocks.redirect(url),
}));
vi.mock("@/utils/email-account", () => ({
  checkUserOwnsEmailAccount: async () => ({}),
}));
vi.mock("@/utils/i18n/server", async () => {
  const { i18n } = await import("@lingui/core");
  i18n.loadAndActivate({ locale: "en", messages: {} });
  return { initLingui: async () => i18n };
});
vi.mock("@/app/(app)/[emailAccountId]/PermissionsCheck", () => ({
  PermissionsCheck: () => null,
}));
vi.mock("@/providers/EmailLabelsProvider", () => ({
  EmailLabelsProvider: ({ children }: { children: ReactNode }) => children,
}));
vi.mock("@/app/(app)/[emailAccountId]/assistant/AIChatButton", () => ({
  AIChatButton: () => null,
}));
vi.mock(
  "@/app/(app)/[emailAccountId]/assistant/AllRulesDisabledBanner",
  () => ({
    AllRulesDisabledBanner: () => null,
  }),
);
vi.mock("@/components/VideoCard", () => ({ DismissibleVideoCard: () => null }));
vi.mock("@/app/(app)/[emailAccountId]/automation/AutomationTabs", () => ({
  AutomationTabs: () => null,
}));

import AutomationPage from "./page";

describe("rules page", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.cookieGet.mockReturnValue(undefined);
    mocks.findRule.mockResolvedValue(null);
  });

  it("opens for someone with no rule, with the set-up tour as one link", async () => {
    const page = await AutomationPage({
      params: Promise.resolve({ emailAccountId: "account-1" }),
    });
    expect(mocks.redirect).not.toHaveBeenCalled();
    expect(hrefs(page)).toContain("/account-1/onboarding?step=labels");
  });
});

function hrefs(node: ReactNode): string[] {
  if (!isValidElement(node)) {
    return Array.isArray(node) ? node.flatMap(hrefs) : [];
  }
  const element = node as ReactElement<{ href?: string; children?: ReactNode }>;
  return [
    ...(typeof element.props.href === "string" ? [element.props.href] : []),
    ...hrefs(element.props.children),
  ];
}

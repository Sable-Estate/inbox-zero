// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("@lingui/react/macro", () => ({
  useLingui: () => ({ t: (strings: TemplateStringsArray) => strings.join("") }),
}));
vi.mock("./useCompleteOnboarding", () => ({
  useCompleteOnboarding: () => ({ completeAndRedirect: vi.fn() }),
}));

import { OnboardingCloseLink } from "./OnboardingCloseButton";

afterEach(cleanup);

describe("a welcome window of another flow", () => {
  it("closes by a link named Close", () => {
    render(<OnboardingCloseLink href="/account-1/briefs" />);
    expect(
      screen.getByRole("link", { name: "Close" }).getAttribute("href"),
    ).toBe("/account-1/briefs");
  });
});

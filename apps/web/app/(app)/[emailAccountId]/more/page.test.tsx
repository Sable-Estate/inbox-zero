/** @vitest-environment jsdom */

import { msg } from "@lingui/core/macro";
import React from "react";
import { cleanup, render, screen } from "@testing-library/react";
import { BriefcaseIcon, SettingsIcon } from "lucide-react";
import { afterEach, describe, expect, it, vi } from "vitest";
import MorePage from "./page";

(globalThis as { React?: typeof React }).React = React;

vi.mock("next/link", () => ({
  default: ({ children, href }: React.ComponentProps<"a">) => (
    <a href={href}>{children}</a>
  ),
}));
vi.mock("jotai", () => ({ useSetAtom: () => vi.fn() }));
vi.mock("@/store/command-palette", () => ({ feedbackDialogOpenAtom: {} }));
vi.mock("@/components/PageHeader", () => ({ PageHeader: () => null }));
vi.mock("@/components/PageWrapper", () => ({
  PageWrapper: ({ children }: { children: React.ReactNode }) => (
    <div>{children}</div>
  ),
}));
vi.mock("@/components/AppNavigation", () => ({
  useAppNavigation: () => ({
    items: [{ name: "Projects" }],
    moreItems: [
      {
        name: "Projects",
        label: msg`Projects`,
        href: "/a/projects",
        icon: BriefcaseIcon,
      },
      {
        name: "Settings",
        label: msg`Settings`,
        href: "/a/settings",
        icon: SettingsIcon,
      },
    ],
  }),
}));

afterEach(cleanup);

describe("More page", () => {
  it("drops what the desktop side menu already has, and keeps it on the phone", () => {
    render(<MorePage />);
    const projects = screen.getByText("Projects").closest("[class*='h-full']");
    expect(projects?.className).toContain("min-[821px]:hidden");
    const settings = screen.getByText("Settings").closest("[class*='h-full']");
    expect(settings?.className).not.toContain("min-[821px]:hidden");
  });
});

/** @vitest-environment jsdom */

import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SideNav } from "./SideNav";

vi.mock("next/navigation", () => ({
  usePathname: () => "/account-1/settings",
}));
vi.mock("@/components/AccountSwitcher", () => ({
  AccountSwitcher: () => <button type="button">Work account</button>,
}));
vi.mock("@/components/NavUser", () => ({
  NavUser: () => <button type="button">Work account</button>,
}));
vi.mock("@/components/AppNavigation", () => ({ AppNavigation: () => null }));
vi.mock("@/components/AppSidebarHeader", () => ({
  AppSidebarHeader: () => null,
}));
vi.mock("@/components/DesktopUpdateMenuItem", () => ({
  DesktopUpdateMenuItem: () => null,
}));
vi.mock("@/components/FeedbackDialog", () => ({
  FeedbackSidebarButton: () => null,
}));
vi.mock("@/components/SetupProgressCard", () => ({
  SetupProgressCard: () => null,
}));
vi.mock("@/components/SideNavMenu", () => ({ SideNavMenu: () => null }));
vi.mock("@/components/sidebar-cards/SidebarCards", () => ({
  SidebarCards: () => null,
}));
vi.mock("@/components/ui/sidebar", () => ({
  Sidebar: ({ children }: { children: React.ReactNode }) => (
    <div>{children}</div>
  ),
  SidebarContent: ({ children }: { children: React.ReactNode }) => (
    <div>{children}</div>
  ),
  SidebarFooter: ({ children }: { children: React.ReactNode }) => (
    <div>{children}</div>
  ),
  SidebarGroupContent: ({ children }: { children: React.ReactNode }) => (
    <div>{children}</div>
  ),
  SidebarHeader: ({ children }: { children: React.ReactNode }) => (
    <div>{children}</div>
  ),
  SidebarMenu: ({ children }: { children: React.ReactNode }) => (
    <div>{children}</div>
  ),
  SidebarMenuItem: ({ children }: { children: React.ReactNode }) => (
    <div>{children}</div>
  ),
  useSidebar: () => ({ state: ["left-sidebar"], isMobile: false }),
}));

afterEach(cleanup);

describe("SideNav", () => {
  it("shows the account once at the top", () => {
    render(<SideNav feedbackEnabled={false} />);
    expect(
      screen.getAllByRole("button", { name: "Work account" }),
    ).toHaveLength(1);
  });
});

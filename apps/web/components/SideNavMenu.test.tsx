/** @vitest-environment jsdom */

import React from "react";
import { cleanup, render, screen } from "@testing-library/react";
import { InboxIcon, SunIcon } from "lucide-react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SideNavMenu } from "./SideNavMenu";

(globalThis as { React?: typeof React }).React = React;

vi.mock("next/link", () => ({
  default: ({ children, href }: React.ComponentProps<"a">) => (
    <a href={href}>{children}</a>
  ),
}));
vi.mock("next/navigation", () => ({ usePathname: () => "/a/mail" }));
vi.mock("posthog-js/react", () => ({
  usePostHog: () => ({ capture: vi.fn() }),
}));
vi.mock("@/components/ui/sidebar", () => ({
  SidebarMenu: ({ children }: { children: React.ReactNode }) => (
    <ul>{children}</ul>
  ),
  SidebarMenuItem: ({ children }: { children: React.ReactNode }) => (
    <li>{children}</li>
  ),
  SidebarMenuButton: ({
    children,
    isActive,
  }: {
    children: React.ReactElement;
    isActive?: boolean;
  }) => <div data-active={String(Boolean(isActive))}>{children}</div>,
  useSidebar: () => ({ closeMobileSidebar: vi.fn() }),
}));

afterEach(cleanup);

const rowOf = (name: string) =>
  screen.getByText(name).closest("[data-active]")?.getAttribute("data-active");

describe("SideNavMenu", () => {
  it("lets a row that says it is not chosen stay unchosen, even at its own address", () => {
    render(
      <SideNavMenu
        activeHref="/a/mail"
        items={[
          { name: "Emails", href: "/a/mail", icon: InboxIcon, active: false },
          { name: "Today", href: "/a/today", icon: SunIcon, active: false },
        ]}
      />,
    );
    expect(rowOf("Emails")).toBe("false");
  });

  it("falls back to the address when a row says nothing", () => {
    render(
      <SideNavMenu
        activeHref="/a/mail"
        items={[{ name: "Emails", href: "/a/mail", icon: InboxIcon }]}
      />,
    );
    expect(rowOf("Emails")).toBe("true");
  });
});

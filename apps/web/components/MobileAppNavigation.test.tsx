/** @vitest-environment jsdom */

import type React from "react";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FolderIcon, InboxIcon, MoreHorizontalIcon } from "lucide-react";
import { msg } from "@lingui/core/macro";
import { MobileAppNavigation } from "./MobileAppNavigation";

const onOpen = vi.fn();
let pathname = "/account-1/storage";
let composeOpen = false;
let threadId: string | null = null;

vi.mock("next/navigation", () => ({
  usePathname: () => pathname,
  useSearchParams: () => ({
    get: (key: string) => (key === "thread-id" ? threadId : null),
  }),
}));
vi.mock("next/link", () => ({
  default: ({ children, ...props }: React.ComponentProps<"a">) => (
    <a {...props}>{children}</a>
  ),
}));
vi.mock("@/hooks/useDisplayedEmail", () => ({
  useDisplayedEmail: () => ({ threadId }),
}));
vi.mock("@/providers/ComposeModalProvider", () => ({
  useComposeModal: () => ({ onOpen, isOpen: composeOpen }),
}));
vi.mock("./AppNavigation", () => ({
  useAppNavigation: () => ({
    items: [
      {
        name: "Emails",
        label: msg`Emails`,
        href: "/account-1/mail",
        icon: InboxIcon,
        count: 4,
      },
      {
        name: "Files",
        label: msg`Files`,
        href: "/account-1/storage",
        icon: FolderIcon,
      },
      {
        name: "Projects",
        label: msg`Projects`,
        href: "/account-1/projects",
        icon: FolderIcon,
      },
      {
        name: "More",
        label: msg`More`,
        href: "/account-1/more",
        icon: MoreHorizontalIcon,
      },
    ],
  }),
}));

beforeEach(() => {
  onOpen.mockClear();
  pathname = "/account-1/storage";
  composeOpen = false;
  threadId = null;
});
afterEach(cleanup);

describe("MobileAppNavigation", () => {
  it.each([
    "/account-1/today",
    "/account-1/mail",
  ])("opens New email from %s", (path) => {
    pathname = path;
    render(<MobileAppNavigation />);
    fireEvent.click(screen.getByRole("button", { name: "New email" }));
    expect(onOpen).toHaveBeenCalledOnce();
  });

  it.each([
    "/account-1/more",
    "/account-1/settings",
    "/account-1/storage",
    "/account-1/projects",
    "/account-1/mail/chats",
  ])("keeps the floating button off %s", (path) => {
    pathname = path;
    render(<MobileAppNavigation />);
    expect(screen.queryByRole("button", { name: "New email" })).toBeNull();
  });

  it("marks only More on Projects, which the phone bar doesn't have", () => {
    pathname = "/account-1/projects";
    render(<MobileAppNavigation />);
    const current = screen
      .getAllByRole("link")
      .filter((link) => link.getAttribute("aria-current") === "page")
      .map((link) => link.textContent);
    expect(current).toEqual(["More"]);
  });

  it("names the navigation, exposes keyboard links and marks the active route", () => {
    render(<MobileAppNavigation />);
    expect(
      screen.getByRole("navigation", { name: "Primary navigation" }),
    ).toBeDefined();
    expect(
      screen.getByRole("link", { name: "Files" }).getAttribute("aria-current"),
    ).toBe("page");
    expect(
      screen.getByRole("link", { name: /Emails/ }).getAttribute("href"),
    ).toBe("/account-1/mail");
  });

  it("keeps Projects out of the bottom bar on a phone: it is under More", () => {
    render(<MobileAppNavigation />);
    expect(screen.queryByRole("link", { name: "Projects" })).toBeNull();
    expect(screen.getByRole("link", { name: "More" })).toBeDefined();
  });

  it("hides the floating button for an open email and while composing", () => {
    pathname = "/account-1/mail";
    threadId = "thread-1";
    const { rerender } = render(<MobileAppNavigation />);
    expect(screen.queryByRole("button", { name: "New email" })).toBeNull();
    threadId = null;
    composeOpen = true;
    rerender(<MobileAppNavigation />);
    expect(screen.queryByRole("button", { name: "New email" })).toBeNull();
    expect(
      screen.getByRole("navigation", { name: "Primary navigation" }),
    ).toBeDefined();
  });
});

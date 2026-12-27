/** @vitest-environment jsdom */

import React from "react";
import { cleanup, render } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SideNavWithTopNav } from "./SideNavWithTopNav";

(globalThis as { React?: typeof React }).React = React;

const route = vi.hoisted(() => ({ pathname: "/acc/mail" }));

vi.mock("next/navigation", () => ({ usePathname: () => route.pathname }));
vi.mock("next/dynamic", () => ({ default: () => () => null }));
vi.mock("@/components/SearchEverythingBox", () => ({
  SearchEverythingBox: () => null,
}));
vi.mock("@/components/SideNav", () => ({ SideNav: () => null }));
vi.mock("@/components/MobileAppNavigation", () => ({
  MobileAppNavigation: () => null,
}));
vi.mock("@/components/SidebarRight", () => ({ SidebarRight: () => null }));

vi.stubGlobal("matchMedia", () => ({
  matches: false,
  addEventListener: () => {},
  removeEventListener: () => {},
}));

afterEach(cleanup);

function insetClass(pathname: string) {
  route.pathname = pathname;
  const { container } = render(
    <SideNavWithTopNav
      chatSidebarWidth={400}
      defaultOpen={false}
      feedbackEnabled={false}
    >
      <div>page</div>
    </SideNavWithTopNav>,
  );
  return container.querySelector("main")?.className ?? "";
}

describe("room kept for the bottom bar on a phone", () => {
  it.each([
    "/acc/mail",
    "/acc/mail?threadId=t1",
    "/acc/contacts",
  ])("is only the bar's own height in %s", (pathname) => {
    const className = insetClass(pathname);
    expect(className).toContain(
      "max-[820px]:pb-[calc(3.0625rem+env(safe-area-inset-bottom))]",
    );
    expect(className).not.toContain("9rem");
    expect(className).not.toContain("6rem");
  });
});

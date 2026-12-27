/** @vitest-environment jsdom */

import React from "react";
import { cleanup, render } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ContactsShell } from "./ContactsShell";

(globalThis as { React?: typeof React }).React = React;

vi.mock("next/navigation", () => ({ usePathname: () => "/acc/contacts" }));
vi.mock("./ContactList", () => ({ ContactList: () => <div>list</div> }));

vi.stubGlobal("matchMedia", () => ({
  matches: false,
  addEventListener: () => {},
  removeEventListener: () => {},
}));

afterEach(cleanup);

describe("ContactsShell on a phone", () => {
  it("ends where the bottom bar begins, with no blank strip above it", () => {
    const { container } = render(
      <ContactsShell>
        <div>page</div>
      </ContactsShell>,
    );
    const className = (container.firstElementChild as HTMLElement).className;
    expect(className).toContain(
      "max-[820px]:h-[calc(100svh-8.5rem-env(safe-area-inset-bottom))]",
    );
    expect(className).not.toContain("12rem");
  });
});

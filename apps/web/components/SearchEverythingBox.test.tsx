// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { NuqsTestingAdapter } from "nuqs/adapters/testing";
import { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ShortcutsProvider } from "@/lib/shortcuts/ShortcutsProvider";
import { MAIL_SHORTCUT_SCOPES } from "@/lib/shortcuts/registry";
import type { Command } from "@/lib/commands/types";
import { expectPhoneReadyButtons } from "@/components/email-list/touch-target.test-utils";
import { SearchEverythingBox } from "./SearchEverythingBox";

const mocks = vi.hoisted(() => ({
  push: vi.fn(),
  onOpenCompose: vi.fn(),
  setTheme: vi.fn(),
  rememberRecentSearch: vi.fn(),
  trackMailAction: vi.fn(),
}));

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: mocks.push }),
  usePathname: () => "/account-work/settings",
}));
vi.mock("@/providers/EmailAccountProvider", () => ({
  useAccount: () => ({ emailAccountId: "account-work" }),
}));
vi.mock("@/providers/ComposeModalProvider", () => ({
  useComposeModal: () => ({ onOpen: mocks.onOpenCompose }),
}));
vi.mock("@/hooks/useCommandPaletteCommands", () => ({
  useCommandPaletteCommands: () => ({
    commands: [
      {
        id: "nav-files",
        label: "Go to Files",
        section: "navigation",
        keywords: ["files"],
        action: vi.fn(),
      },
    ] satisfies Command[],
    isLoading: false,
  }),
}));
vi.mock("@/env", () => ({
  env: {
    NEXT_PUBLIC_MAIL_APP_ENABLED: true,
    NEXT_PUBLIC_CONTACTS_ENABLED: false,
  },
}));
vi.mock("swr", () => ({ default: () => ({ data: undefined }) }));
vi.mock("next-themes", () => ({
  useTheme: () => ({ setTheme: mocks.setTheme }),
}));
vi.mock("@/store/mail-search-history", () => ({
  readRecentSearches: () => [],
  matchRecentSearches: () => [],
  rememberRecentSearch: mocks.rememberRecentSearch,
}));
vi.mock("@/utils/analytics/mail-usage", () => ({
  trackMailAction: mocks.trackMailAction,
}));
vi.mock("@lingui/react/macro", () => ({
  Trans: ({ children }: { children: unknown }) => children,
  useLingui: () => ({
    t: (strings: TemplateStringsArray, ...values: unknown[]) =>
      strings.reduce(
        (acc, part, index) => acc + part + String(values[index] ?? ""),
        "",
      ),
  }),
}));

function renderPageBox(searchParams = "") {
  return render(
    <ShortcutsProvider scopes={MAIL_SHORTCUT_SCOPES}>
      <NuqsTestingAdapter searchParams={searchParams} hasMemory>
        <SearchEverythingBox mode="page" />
      </NuqsTestingAdapter>
    </ShortcutsProvider>,
  );
}

function MailHarness({ onSearch }: { onSearch: (query: string) => void }) {
  const [value, setValue] = useState("");
  const [committed, setCommitted] = useState("");
  return (
    <SearchEverythingBox
      mode="mail"
      searchQuery={committed}
      searchValue={value}
      onSearch={(query) => {
        setCommitted(query);
        onSearch(query);
      }}
      onSearchChange={setValue}
    />
  );
}

function renderMailBox(onSearch: (query: string) => void) {
  return render(
    <ShortcutsProvider scopes={MAIL_SHORTCUT_SCOPES}>
      <NuqsTestingAdapter hasMemory>
        <MailHarness onSearch={onSearch} />
      </NuqsTestingAdapter>
    </ShortcutsProvider>,
  );
}

function boxInput() {
  return screen.getByRole("combobox", { name: "Search everything" });
}

describe("SearchEverythingBox", () => {
  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
  });

  it("email from dana + Enter opens the search page", () => {
    renderPageBox();
    const input = boxInput();
    fireEvent.change(input, { target: { value: "email from dana" } });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(mocks.push).toHaveBeenCalledWith(
      "/account-work/search?q=email%20from%20dana",
    );
    expect(mocks.onOpenCompose).not.toHaveBeenCalled();
  });

  it("new email + Enter runs the command instead of searching", () => {
    renderPageBox();
    const input = boxInput();
    fireEvent.change(input, { target: { value: "new email" } });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(mocks.onOpenCompose).toHaveBeenCalled();
    expect(mocks.push).not.toHaveBeenCalled();
  });

  it("arrow keys choose an option and Enter runs it", () => {
    renderPageBox();
    const input = boxInput();
    fireEvent.focus(input);
    fireEvent.change(input, { target: { value: "lease" } });
    fireEvent.keyDown(input, { key: "ArrowDown" });
    expect(input.getAttribute("aria-activedescendant")).toBeTruthy();
    fireEvent.keyDown(input, { key: "Enter" });
    expect(mocks.push).toHaveBeenCalledWith("/account-work/search?q=lease");
  });

  it("lists matching commands under Do something while typing", () => {
    renderPageBox();
    const input = boxInput();
    fireEvent.focus(input);
    fireEvent.change(input, { target: { value: "files" } });
    expect(screen.getByText("Do something")).toBeTruthy();
    expect(screen.getByRole("option", { name: /Go to Files/ })).toBeTruthy();
  });

  it("Escape closes the suggestions", () => {
    renderPageBox();
    const input = boxInput();
    fireEvent.focus(input);
    expect(screen.getByRole("listbox")).toBeTruthy();
    fireEvent.keyDown(input, { key: "Escape" });
    expect(screen.queryByRole("listbox")).toBeNull();
  });

  it("Search only in Emails filters the list through onSearch", () => {
    const onSearch = vi.fn();
    renderMailBox(onSearch);
    const input = boxInput();
    fireEvent.focus(input);
    fireEvent.change(input, { target: { value: "lease" } });
    fireEvent.mouseDown(
      screen.getByRole("option", { name: /Search only in Emails/ }),
    );
    expect(onSearch).toHaveBeenCalledWith("lease");
    expect(mocks.push).not.toHaveBeenCalled();
    expect(mocks.rememberRecentSearch).toHaveBeenCalledWith(
      "account-work",
      "lease",
    );
  });

  it("Enter in Emails opens the search page for everything", () => {
    const onSearch = vi.fn();
    renderMailBox(onSearch);
    const input = boxInput();
    fireEvent.change(input, { target: { value: "lease" } });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(mocks.push).toHaveBeenCalledWith("/account-work/search?q=lease");
    expect(onSearch).not.toHaveBeenCalled();
  });

  it("/ reaches the box when the cursor is in no field", () => {
    renderPageBox();
    fireEvent.keyDown(document.body, { key: "/" });
    expect(document.activeElement).toBe(boxInput());
  });

  it("/ does nothing while typing in another field", () => {
    renderPageBox();
    const other = document.createElement("input");
    document.body.appendChild(other);
    other.focus();
    fireEvent.keyDown(other, { key: "/" });
    expect(document.activeElement).toBe(other);
    other.remove();
  });

  it("/ does nothing inside an open dialog", () => {
    renderPageBox();
    const dialog = document.createElement("div");
    dialog.setAttribute("role", "dialog");
    const button = document.createElement("button");
    dialog.appendChild(button);
    document.body.appendChild(dialog);
    button.focus();
    fireEvent.keyDown(button, { key: "/" });
    expect(document.activeElement).toBe(button);
    dialog.remove();
  });

  it("the search page address puts its words back in the box", () => {
    renderPageBox("?q=lease");
    expect((boxInput() as HTMLInputElement).value).toBe("lease");
  });

  it("gives its buttons a name and 44 px on a phone", () => {
    renderMailBox(vi.fn());
    fireEvent.change(boxInput(), { target: { value: "lease" } });
    const names = expectPhoneReadyButtons(
      screen.getByRole("search").parentElement as HTMLElement,
    );
    expect(names).toEqual(["Clear search", "Show search options"]);
  });

  it("takes a row of its own on a phone in Emails, so there is room to type", () => {
    renderMailBox(vi.fn());
    const field = screen.getByRole("search").parentElement?.parentElement;
    expect(field?.className).toContain("max-sm:basis-full");
    expect(field?.className).toContain("max-sm:order-last");
    expect(field?.className).toContain("max-sm:min-w-[12rem]");
  });
});

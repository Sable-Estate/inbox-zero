/** @vitest-environment jsdom */

import React from "react";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { FolderPicker } from "./FolderPicker";
import { MailboxPicker } from "./MailboxPicker";

(globalThis as { React?: typeof React }).React = React;

const push = vi.fn();
let accounts = [
  {
    id: "a1",
    email: "pat@work.example.com",
    mailboxName: "Work",
    mailboxColor: null,
  },
  {
    id: "a2",
    email: "pat@home.example.org",
    mailboxName: null,
    mailboxColor: null,
  },
];

vi.mock("@/utils/actions/all-accounts", () => ({
  updateAllAccountsSelectionAction: vi.fn(),
  reorderEmailAccountsAction: vi.fn(),
}));
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push }),
  useSearchParams: () => new URLSearchParams("type=sent"),
}));
vi.mock("@/providers/EmailAccountProvider", () => ({
  useAccount: () => ({ emailAccountId: "a1" }),
}));
vi.mock("@/hooks/useAccounts", () => ({
  useAccounts: () => ({
    data: {
      emailAccounts: accounts.map((a) => ({
        ...a,
        account: { disconnectedAt: null, provider: "google" },
      })),
    },
    mutate: vi.fn(),
  }),
}));

afterEach(() => {
  cleanup();
  push.mockClear();
});

function openWithKeyboard(name: RegExp) {
  const trigger = screen.getByRole("button", { name });
  trigger.focus();
  fireEvent.keyDown(trigger, { key: "Enter" });
}

describe("pickers by keyboard alone", () => {
  it("opens the folder picker with Enter and picks Snoozed with Enter", () => {
    render(<FolderPicker />);
    openWithKeyboard(/Sent/);
    for (const name of [
      "Inbox",
      "Drafts",
      "Scheduled",
      "Sent",
      "Snoozed",
      "Archive",
      "Spam",
      "Bin",
      "Starred",
    ]) {
      expect(screen.getByRole("menuitem", { name })).toBeTruthy();
    }
    const item = screen.getByRole("menuitem", { name: "Snoozed" });
    item.focus();
    fireEvent.keyDown(item, { key: "Enter" });
    expect(push).toHaveBeenCalledWith("/a1/mail?type=snoozed");
  });

  it("opens the mailbox picker with Enter and chooses a mailbox, keeping the folder", () => {
    render(<MailboxPicker isAllAccounts={false} />);
    openWithKeyboard(/Work/);
    expect(
      screen.getByRole("menuitem", { name: /All mailboxes/ }),
    ).toBeTruthy();
    expect(screen.getByText("pat@home.example.org")).toBeTruthy();
    const item = screen
      .getByText("pat@home.example.org")
      .closest("[role=menuitem]")!;
    (item as HTMLElement).focus();
    fireEvent.keyDown(item, { key: "Enter" });
    expect(push).toHaveBeenCalledWith("/a2/mail?type=sent");
  });

  it("shows no picker for a single mailbox", () => {
    accounts = accounts.slice(0, 1);
    render(<MailboxPicker isAllAccounts={false} />);
    expect(screen.queryByRole("button")).toBeNull();
  });
});

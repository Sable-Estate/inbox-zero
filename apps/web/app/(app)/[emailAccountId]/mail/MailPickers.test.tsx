/** @vitest-environment jsdom */

import React from "react";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  within,
} from "@testing-library/react";
import { SWRConfig } from "swr";
import { afterEach, describe, expect, it, vi } from "vitest";
import { FolderPicker } from "./FolderPicker";
import { MailboxPicker } from "./MailboxPicker";

(globalThis as { React?: typeof React }).React = React;

const push = vi.fn();
let search = "type=sent";
let labels: Array<{ id: string; name: string; labelListVisibility?: string }> =
  [];
let folders: unknown[] = [];
let provider = "google";
let labelCounts = new Map<string, unknown>();
const observed = vi.hoisted(() => ({
  observeMailboxCounts: vi.fn(),
}));
const allAccounts = [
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
let accounts = allAccounts;

vi.mock("@/utils/actions/all-accounts", () => ({
  updateAllAccountsSelectionAction: vi.fn(),
  reorderEmailAccountsAction: vi.fn(),
}));
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push }),
  useSearchParams: () => new URLSearchParams(search),
}));
vi.mock("@/providers/EmailAccountProvider", () => ({
  useAccount: () => ({ emailAccountId: "a1", provider }),
}));
vi.mock("@/hooks/useLabels", () => ({
  useLabels: () => ({ userLabels: labels }),
}));
vi.mock("@/hooks/useFolders", () => ({
  useFolders: () => ({ folders }),
}));
vi.mock("@/hooks/useLabelCounts", () => ({
  useLabelCounts: () => ({ countsById: labelCounts }),
}));
vi.mock("@inboxzero/mail-react/MailEngineProvider", () => ({
  useOptionalMailClient: () => observed,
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
  search = "type=sent";
  labels = [];
  folders = [];
  provider = "google";
  labelCounts = new Map();
  accounts = allAccounts;
  observed.observeMailboxCounts.mockReset();
  observed.observeMailboxCounts.mockImplementation(() => ({
    getSnapshot: () => ({}),
    subscribe: () => () => {},
    close: () => {},
  }));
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
      "Trash",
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
    render(
      <MailboxPicker isAllAccounts={false} joinedAccountIds={["a1", "a2"]} />,
    );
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
    render(
      <MailboxPicker isAllAccounts={false} joinedAccountIds={["a1", "a2"]} />,
    );
    expect(screen.queryByRole("button")).toBeNull();
  });
});

function snapshot(
  counts: Array<{ id: string; unread: number; total: number }>,
) {
  return {
    getSnapshot: () => ({
      data: {
        counts: counts.map((c) => ({
          id: c.id,
          unreadConversations: c.unread,
          matchingConversations: c.total,
        })),
      },
    }),
    subscribe: () => () => {},
    close: () => {},
  };
}

describe("folder picker: everything of the side menu", () => {
  it("lists categories, nested visible labels and no hidden label, and opens the side menu's address", () => {
    labels = [
      { id: "L1", name: "Clients" },
      { id: "L2", name: "Clients/Acme" },
      { id: "L3", name: "Secret", labelListVisibility: "labelHide" },
    ];
    render(<FolderPicker />);
    openWithKeyboard(/Sent/);
    expect(screen.getByRole("menuitem", { name: "Personal" })).toBeTruthy();
    expect(screen.getByRole("menuitem", { name: "Clients" })).toBeTruthy();
    expect(screen.queryByRole("menuitem", { name: "Secret" })).toBeNull();
    const acme = screen.getByRole("menuitem", { name: "Acme" });
    fireEvent.keyDown(acme, { key: "Enter" });
    expect(push).toHaveBeenCalledWith("/a1/mail?type=label&labelId=L2");
  });

  it("names the open label on the button", () => {
    labels = [{ id: "L1", name: "Clients" }];
    search = "type=label&labelId=L1";
    render(<FolderPicker />);
    expect(screen.getByRole("button", { name: /Clients/ })).toBeTruthy();
  });

  it("names the open Outlook folder on the button and lists folders by level", () => {
    provider = "microsoft";
    folders = [
      {
        id: "f1",
        displayName: "Projects",
        childFolders: [{ id: "f2", displayName: "2026", childFolders: [] }],
      },
    ];
    search = "type=folder&folderId=f2";
    render(<FolderPicker />);
    const trigger = screen.getByRole("button", { name: /2026/ });
    trigger.focus();
    fireEvent.keyDown(trigger, { key: "Enter" });
    expect(screen.getByRole("menuitem", { name: "Projects" })).toBeTruthy();
  });

  it("names the open category on the button", () => {
    search = "type=CATEGORY_SOCIAL";
    render(<FolderPicker />);
    expect(screen.getByRole("button", { name: /Social/ })).toBeTruthy();
  });

  it("filters by keyboard once there are more than 12 entries", () => {
    labels = Array.from({ length: 14 }, (_, i) => ({
      id: `L${i}`,
      name: `Project ${i}`,
    }));
    render(<FolderPicker />);
    openWithKeyboard(/Sent/);
    const field = screen.getByRole("textbox", { name: "Filter" });
    fireEvent.change(field, { target: { value: "project 13" } });
    expect(screen.getAllByRole("menuitem", { name: /Project/ })).toHaveLength(
      1,
    );
    expect(screen.getByRole("menuitem", { name: "Project 13" })).toBeTruthy();
  });

  it("has no filter field for a short list", () => {
    labels = [{ id: "L1", name: "One" }];
    render(<FolderPicker />);
    openWithKeyboard(/Sent/);
    expect(screen.queryByRole("textbox")).toBeNull();
  });

  it("shows no categories, folders or labels for all mailboxes", () => {
    labels = [{ id: "L1", name: "Clients" }];
    render(<FolderPicker allAccountIds={["a1", "a2"]} />);
    openWithKeyboard(/Sent/);
    expect(screen.queryByRole("menuitem", { name: "Clients" })).toBeNull();
    expect(screen.queryByRole("menuitem", { name: "Personal" })).toBeNull();
  });
});

describe("counts in the pickers", () => {
  it("shows Inbox unread and the number of Drafts for one mailbox, and nothing for what isn't known", () => {
    labelCounts = new Map([
      ["INBOX", { id: "INBOX", unread: 5, total: 40 }],
      ["DRAFT", { id: "DRAFT", unread: 0, total: 2 }],
    ]);
    render(<FolderPicker />);
    openWithKeyboard(/Sent/);
    expect(
      within(screen.getByRole("menuitem", { name: /Inbox/ })).getByText("5"),
    ).toBeTruthy();
    expect(
      within(screen.getByRole("menuitem", { name: /Drafts/ })).getByText("2"),
    ).toBeTruthy();
    const scheduled = screen.getByRole("menuitem", { name: /Scheduled/ });
    expect(scheduled.textContent).toBe("Scheduled");
    expect(scheduled.textContent).not.toContain("0");
  });

  it("asks for Scheduled only when the menu opens and shows the length of the list", async () => {
    const fetcher = vi.fn(async () => ({
      scheduledEmails: [
        { id: "s1", sendAt: "2026-12-26T09:00:00.000Z" },
        { id: "s2", sendAt: "2026-12-27T09:00:00.000Z" },
        { id: "s3", sendAt: "2026-12-28T09:00:00.000Z" },
      ],
    }));
    render(
      <SWRConfig value={{ fetcher, dedupingInterval: 0 }}>
        <FolderPicker />
      </SWRConfig>,
    );
    expect(fetcher).not.toHaveBeenCalled();
    openWithKeyboard(/Sent/);
    const item = screen.getByRole("menuitem", { name: /Scheduled/ });
    expect(await within(item).findByText("3")).toBeTruthy();
  });

  it("shows unread and drafts of all mailboxes together from the mail client", () => {
    observed.observeMailboxCounts.mockImplementation(({ targets }) =>
      snapshot(
        targets.map((t: { id: string }) =>
          t.id === "unread"
            ? { id: "unread", unread: 0, total: 7 }
            : { id: "draft", unread: 0, total: 4 },
        ),
      ),
    );
    render(<FolderPicker allAccountIds={["a1", "a2"]} />);
    expect(observed.observeMailboxCounts).not.toHaveBeenCalled();
    openWithKeyboard(/Sent/);
    expect(
      within(screen.getByRole("menuitem", { name: /Inbox/ })).getByText("7"),
    ).toBeTruthy();
    expect(
      within(screen.getByRole("menuitem", { name: /Drafts/ })).getByText("4"),
    ).toBeTruthy();
  });

  it("shows unread for each mailbox and for all, nothing for a mailbox not known yet", () => {
    observed.observeMailboxCounts.mockImplementation(({ accountIds }) =>
      accountIds.length === 2
        ? snapshot([{ id: "all", unread: 0, total: 9 }])
        : accountIds[0] === "a1"
          ? snapshot([{ id: "a1", unread: 0, total: 6 }])
          : {
              getSnapshot: () => ({}),
              subscribe: () => () => {},
              close: () => {},
            },
    );
    render(
      <MailboxPicker isAllAccounts={false} joinedAccountIds={["a1", "a2"]} />,
    );
    openWithKeyboard(/Work/);
    const all = screen.getByRole("menuitem", { name: /All mailboxes/ });
    expect(within(all).getByText("9")).toBeTruthy();
    const home = screen
      .getByText("pat@home.example.org")
      .closest("[role=menuitem]")!;
    expect(home.textContent).not.toMatch(/\d/);
  });
});

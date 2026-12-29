/** @vitest-environment jsdom */

import React from "react";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ThreadRow, type ThreadRowProps } from "./ThreadRow";
import { MailboxDisplayProvider } from "./MailboxDisplayContext";
import { MAILBOX_COLORS } from "@/utils/mailbox/mailbox-display";
import type { ListThread } from "./types";
import type { EmailLabels } from "@/providers/email-label-types";

vi.mock("@/components/tags/tag-actions", () => ({
  acceptOrRefuse: vi.fn(),
}));
const tagState = vi.hoisted(() => ({
  enabled: false,
  tags: undefined as
    | {
        tags: { id: string; name: string; kind: string; suggested?: boolean }[];
        available: boolean;
      }
    | undefined,
  asked: [] as boolean[],
}));
vi.mock("@/components/tags/use-tags", () => ({
  TAGS_CHANGED_EVENT: "raven:tags-changed",
  withNames: (tags: unknown[]) => tags,
  useTagMenu: () => ({
    loaded: true,
    enabled: tagState.enabled,
    tags: [],
    mailAfter: tagState.enabled ? { "acc-1": "2025-01-01T00:00:00.000Z" } : {},
  }),
  usePlaceTags: (_place: unknown, enabled: boolean) => {
    tagState.asked.push(enabled);
    return enabled ? tagState.tags : undefined;
  },
}));
vi.mock("@/providers/EmailAccountProvider", () => ({
  useAccount: () => ({ emailAccountId: "acc-1" }),
}));

(globalThis as { React?: typeof React }).React = React;

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("ThreadRow tags", () => {
  afterEach(() => {
    tagState.enabled = false;
    tagState.tags = undefined;
    tagState.asked = [];
  });

  it("engine off: no chip and nothing asked", () => {
    render(row(thread([false], "Subject", [])));
    expect(tagState.asked.every((asked) => asked === false)).toBe(true);
    expect(screen.queryByText("Acme")).toBeNull();
  });

  it("tags stand before mail labels, two on a row, then +1", () => {
    tagState.enabled = true;
    tagState.tags = {
      available: true,
      tags: [
        { id: "1", name: "Acme", kind: "company" },
        { id: "2", name: "Plan", kind: "project" },
        { id: "3", name: "Extra", kind: "topic" },
      ],
    };
    const label = { id: "Label_x", name: "Receipts" };
    const { container } = render(
      row(thread([false], "Subject", [label.id]), {
        userLabels: { [label.id]: label },
      }),
    );
    expect(screen.getByText("Acme")).toBeTruthy();
    expect(screen.getByText("Plan")).toBeTruthy();
    expect(screen.queryByText("Extra")).toBeNull();
    expect(screen.getByText("+1")).toBeTruthy();
    const text = container.textContent ?? "";
    expect(text.indexOf("Acme")).toBeLessThan(text.indexOf("Receipts"));
    // the mail label is unchanged
    expect(screen.getByText("Receipts")).toBeTruthy();
  });
});

describe("ThreadRow", () => {
  it("shows an attachment indicator when any message in the thread has one", () => {
    render(row(thread([false, true])));

    expect(screen.getByText("Has attachment")).toBeTruthy();
  });

  it("omits the attachment indicator for threads without attachments", () => {
    render(row(thread([false, undefined])));

    expect(screen.queryByText("Has attachment")).toBeNull();
  });

  it("copies a one-time code from the row without opening the thread", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    const onOpen = vi.fn();
    const otpLabel = { id: "Label_otp", name: "OTP" };
    render(
      row(thread([undefined], "Use code 235578 to log in", [otpLabel.id]), {
        onOpen,
        userLabels: { [otpLabel.id]: otpLabel },
      }),
    );

    const button = screen.getByRole("button", { name: "Copy code 235578" });
    fireEvent.click(button);
    fireEvent.keyDown(button, { key: "Enter" });

    expect(writeText).toHaveBeenCalledWith("235578");
    expect(onOpen).not.toHaveBeenCalled();
  });

  it("toggles selection instead of opening when the list already has a selection", () => {
    const onOpen = vi.fn();
    const onToggleSelect = vi.fn();
    render(
      row(thread([undefined]), {
        hasAnySelection: true,
        onOpen,
        onToggleSelect,
      }),
    );

    fireEvent.click(screen.getByRole("option"));

    expect(onToggleSelect).toHaveBeenCalledWith(0);
    expect(onOpen).not.toHaveBeenCalled();
  });

  it("toggles selection on Cmd/Ctrl-click without opening", () => {
    const onOpen = vi.fn();
    const onToggleSelect = vi.fn();
    render(row(thread([undefined]), { onOpen, onToggleSelect }));

    fireEvent.click(screen.getByRole("option"), { metaKey: true });
    fireEvent.click(screen.getByRole("option"), { ctrlKey: true });

    expect(onToggleSelect).toHaveBeenCalledTimes(2);
    expect(onOpen).not.toHaveBeenCalled();
  });

  it("opens the thread on a plain click when nothing is selected", () => {
    const onOpen = vi.fn();
    const onToggleSelect = vi.fn();
    render(row(thread([undefined]), { onOpen, onToggleSelect }));

    fireEvent.click(screen.getByRole("option"));

    expect(onOpen).toHaveBeenCalledWith(0);
    expect(onToggleSelect).not.toHaveBeenCalled();
  });

  it("extends a range on Shift-click and opens on Enter", () => {
    const onOpen = vi.fn();
    const onSelectRangeTo = vi.fn();
    render(
      row(thread([undefined]), {
        hasAnySelection: true,
        onOpen,
        onSelectRangeTo,
        onToggleSelect: () => {},
      }),
    );

    fireEvent.click(screen.getByRole("option"), { shiftKey: true });
    fireEvent.keyDown(screen.getByRole("option"), { key: "Enter" });

    expect(onSelectRangeTo).toHaveBeenCalledWith(0);
    expect(onOpen).toHaveBeenCalledWith(0);
  });

  it("marks the row as a draft while a local reply is unsent", () => {
    const { rerender } = render(row(thread([undefined])));
    expect(screen.queryByText("Draft")).toBeNull();

    rerender(row(thread([undefined]), { hasLocalDraft: true }));

    expect(screen.getByText("Draft")).toBeTruthy();
  });

  it("does not offer a code to copy on ordinary mail with numbers", () => {
    render(row(thread([undefined], "Invoice 482913 for October")));

    expect(screen.queryByRole("button", { name: /Copy code/ })).toBeNull();
  });
});

function secondMailboxThread(): ListThread {
  return {
    ...thread([false]),
    account: {
      id: "account-2",
      email: "pat@work.example.com",
      name: "Sender Name",
      image: null,
    },
  } as ListThread;
}

describe("ThreadRow mailbox tag and actions", () => {
  it("shows the mailbox name, not the sender's name, in a list of several mailboxes", () => {
    render(
      <MailboxDisplayProvider
        value={{
          "account-2": {
            id: "account-2",
            name: "<b>Work</b>",
            color: MAILBOX_COLORS[0],
          },
        }}
      >
        {row(secondMailboxThread())}
      </MailboxDisplayProvider>,
    );
    expect(screen.getByText("<b>Work</b>")).toBeTruthy();
    expect(document.querySelector("b")).toBeNull();
    expect(screen.queryByText("Sender Name")).toBeNull();
  });

  it("archives, snoozes and deletes the row's own thread without opening it", () => {
    const onOpen = vi.fn();
    const onRowAction = vi.fn();
    const target = secondMailboxThread();
    render(row(target, { onOpen, onRowAction }));
    for (const name of ["Archive", "Snooze", "Delete"]) {
      fireEvent.click(screen.getByRole("button", { name }));
    }
    expect(
      onRowAction.mock.calls.map(([action, t]) => [action, t.account.id]),
    ).toEqual([
      ["archive", "account-2"],
      ["snooze", "account-2"],
      ["trash", "account-2"],
    ]);
    expect(onOpen).not.toHaveBeenCalled();
  });

  it("offers Back to inbox now in the Snoozed list, in place of Snooze, on the row's own mailbox", () => {
    const onRowAction = vi.fn();
    render(
      row(secondMailboxThread(), {
        onRowAction,
        snoozedUntil: new Date("2026-12-26T09:00:00.000Z"),
      }),
    );
    expect(screen.queryByRole("button", { name: "Snooze" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Back to inbox now" }));
    expect(
      onRowAction.mock.calls.map(([action, t]) => [action, t.account.id]),
    ).toEqual([["unsnooze", "account-2"]]);
  });

  it("has no actions when the list gives none", () => {
    render(row(thread([false])));
    expect(screen.queryByRole("button", { name: "Archive" })).toBeNull();
  });
});

describe("ThreadRow in Trash or Spam", () => {
  it("offers only Put back, also for a conversation with a message outside the folder", () => {
    const onRowAction = vi.fn();
    render(
      row(thread([false, false], "Subject", ["INBOX"]), {
        onRowAction,
        putBackView: true,
      }),
    );
    expect(screen.queryByRole("button", { name: "Archive" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Snooze" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Put back" }));
    expect(onRowAction).toHaveBeenCalledWith("putBack", expect.anything());
  });
});

function row(
  listThread: ListThread,
  {
    hasAnySelection = false,
    hasLocalDraft = false,
    onOpen = () => {},
    onSelectRangeTo = () => {},
    onToggleSelect,
    onRowAction,
    putBackView,
    snoozedUntil,
    userLabels = {},
  }: {
    snoozedUntil?: Date;
    hasAnySelection?: boolean;
    hasLocalDraft?: boolean;
    onOpen?: (index: number) => void;
    onSelectRangeTo?: (index: number) => void;
    onToggleSelect?: (index: number) => void;
    onRowAction?: ThreadRowProps["onRowAction"];
    putBackView?: boolean;
    userLabels?: EmailLabels;
  } = {},
) {
  return (
    <ThreadRow
      hasAnySelection={hasAnySelection}
      hasLocalDraft={hasLocalDraft}
      index={0}
      isFocused={false}
      isSelected={false}
      layout="list"
      onOpen={onOpen}
      putBackView={putBackView}
      onRowAction={onRowAction}
      snoozedUntil={snoozedUntil}
      onSelectRangeTo={onSelectRangeTo}
      onToggleSelect={onToggleSelect ?? (() => {})}
      selectionEnabled={Boolean(onToggleSelect)}
      thread={listThread}
      userEmail="me@example.com"
      userLabels={userLabels}
    />
  );
}

function thread(
  attachments: Array<boolean | undefined>,
  subject = "Subject",
  labelIds: string[] = [],
): ListThread {
  const date = "2026-10-12T10:00:00.000Z";
  return {
    id: "thread-1",
    messageIds: attachments.map((_, index) => `message-${index}`),
    snippet: "Snippet",
    plan: undefined,
    plans: [],
    participantMessages: undefined,
    messages: attachments.map((hasAttachment, index) => ({
      id: `message-${index}`,
      threadId: "thread-1",
      snippet: "Snippet",
      subject,
      date,
      internalDate: String(Date.parse(date)),
      labelIds: ["INBOX", ...labelIds],
      parentFolderId: undefined,
      hasAttachment,
      headers: {
        from: "Ada <ada@example.com>",
        to: "me@example.com",
        date,
        subject,
      },
    })),
  };
}

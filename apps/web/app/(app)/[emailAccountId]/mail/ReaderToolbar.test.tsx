/** @vitest-environment jsdom */

import React from "react";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { expectPhoneReadyButtons } from "@/components/email-list/touch-target.test-utils";
import { ReaderToolbar } from "./ReaderToolbar";

(globalThis as { React?: typeof React }).React = React;

vi.mock("@/components/ui/sidebar", () => ({
  useSidebar: () => ({ toggleSidebar: vi.fn(), state: [] }),
}));

afterEach(cleanup);

function bar(props: Partial<React.ComponentProps<typeof ReaderToolbar>> = {}) {
  return (
    <ReaderToolbar
      isStarred={false}
      isUnread={false}
      labelHref={() => "#"}
      labels={[]}
      onArchive={() => {}}
      onBackToInbox={() => {}}
      onMarkRead={() => {}}
      onMarkUnread={() => {}}
      onSnooze={() => {}}
      subject="Subject"
      {...props}
    />
  );
}

describe("ReaderToolbar snoozed", () => {
  it("shows Back to inbox now in place of Snooze for a snoozed email", () => {
    const onEndSnooze = vi.fn();
    render(bar({ onEndSnooze }));
    expect(
      screen.getByRole("button", { name: "Back to inbox now" }),
    ).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Snooze" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Back to inbox now" }));
    expect(onEndSnooze).toHaveBeenCalledTimes(1);
  });
});

describe("ReaderToolbar phone width", () => {
  it("hides Delete, Move and Chat at the same width as the rest of the app (md)", () => {
    render(bar({ onDelete: () => {}, onMove: () => {}, showChat: true }));
    for (const name of ["Delete", "Move", "Chat about this email"]) {
      const className = screen.getByRole("button", { name }).className;
      expect(className).toContain("max-md:hidden");
      expect(className).not.toContain("max-sm:");
    }
  });
});

describe("ReaderToolbar", () => {
  it("has Archive, Snooze, Delete and Move, each with its own action", () => {
    const onArchive = vi.fn();
    const onSnooze = vi.fn();
    const onDelete = vi.fn();
    const onMove = vi.fn();
    render(bar({ onArchive, onSnooze, onDelete, onMove }));
    for (const [name, fn] of [
      ["Archive", onArchive],
      ["Snooze", onSnooze],
      ["Delete", onDelete],
      ["Move", onMove],
    ] as const) {
      fireEvent.click(screen.getByRole("button", { name }));
      expect(fn).toHaveBeenCalledTimes(1);
    }
  });

  it("shows the place in the list and goes to the previous and next email", () => {
    const onPrevious = vi.fn();
    const onNext = vi.fn();
    render(bar({ position: { index: 1, total: 8, onPrevious, onNext } }));
    expect(screen.getByText("2 of 8")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Previous email" }));
    fireEvent.click(screen.getByRole("button", { name: "Next email" }));
    expect(onPrevious).toHaveBeenCalledTimes(1);
    expect(onNext).toHaveBeenCalledTimes(1);
  });

  it("disables previous at the first email and next at the last", () => {
    const { rerender } = render(
      bar({ position: { index: 0, total: 8, onNext: () => {} } }),
    );
    expect(
      screen.getByRole<HTMLButtonElement>("button", { name: "Previous email" })
        .disabled,
    ).toBe(true);
    rerender(bar({ position: { index: 7, total: 8, onPrevious: () => {} } }));
    expect(
      screen.getByRole<HTMLButtonElement>("button", { name: "Next email" })
        .disabled,
    ).toBe(true);
  });
});

describe("ReaderToolbar put back", () => {
  it("has one Put back button in place of Archive and Snooze", () => {
    const onPutBack = vi.fn();
    render(bar({ onPutBack }));
    expect(screen.queryByRole("button", { name: "Archive" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Snooze" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Put back" }));
    expect(onPutBack).toHaveBeenCalledTimes(1);
  });
});

describe("ReaderToolbar touch areas", () => {
  it("gives every button a name and 44 px on a phone, rare ones left to the menu", () => {
    const { container } = render(
      bar({
        onDelete: () => {},
        onMove: () => {},
        position: { index: 0, total: 3, onNext: () => {} },
      }),
    );
    const names = expectPhoneReadyButtons(container, "md");
    expect(names).not.toContain("Delete");
    expect(names).not.toContain("Move");
    expect(names).not.toContain("Chat about this email");
  });
});

describe("ReaderToolbar people panel", () => {
  it("has a button that toggles the panel of everyone on the thread", () => {
    const onToggle = vi.fn();
    render(bar({ participantsPanel: { isOpen: true, onToggle } }));
    const button = screen.getByRole("button", {
      name: "Everyone on this thread",
    });
    expect(button.getAttribute("aria-pressed")).toBe("true");
    fireEvent.click(button);
    expect(onToggle).toHaveBeenCalledTimes(1);
  });

  it("has no such button unless the reader offers the panel", () => {
    render(bar());
    expect(
      screen.queryByRole("button", { name: "Everyone on this thread" }),
    ).toBeNull();
  });
});

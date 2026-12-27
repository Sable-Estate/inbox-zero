/** @vitest-environment jsdom */

import React from "react";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ListToolbar, type ListToolbarProps } from "./ListToolbar";

(globalThis as { React?: typeof React }).React = React;

vi.mock("@/components/ui/sidebar", () => ({
  useSidebar: () => ({ toggleSidebar: vi.fn(), state: ["left-sidebar"] }),
}));
vi.mock("@/components/SearchEverythingBox", () => ({
  SearchEverythingBox: () => <div />,
}));

afterEach(cleanup);

function toolbar(props: Partial<ListToolbarProps> = {}) {
  const noop = () => {};
  return (
    <ListToolbar
      bundleInbox={false}
      expandedPreview={false}
      groupBySender={false}
      isSetupSuggested={false}
      isStarredSelected={false}
      isUnreadSelected={false}
      layout="list"
      onArchiveSelected={noop}
      onClearSelection={noop}
      onDeleteSelected={noop}
      onMarkReadSelected={noop}
      onMarkUnreadSelected={noop}
      onOpenMailNav={noop}
      onSearch={noop}
      onSearchChange={noop}
      onSnoozeSelected={noop}
      onStarSelected={noop}
      onToggleAssistant={noop}
      onToggleLayout={noop}
      onTogglePreview={noop}
      searchQuery=""
      searchValue=""
      selectedCount={1}
      {...props}
    />
  );
}

describe("ListToolbar put back", () => {
  it("offers Put back instead of Archive and Snooze for a selection in Trash or Spam", () => {
    const onPutBackSelected = vi.fn();
    render(toolbar({ onPutBackSelected }));
    expect(screen.queryByRole("button", { name: "Archive" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Snooze" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Put back" }));
    expect(onPutBackSelected).toHaveBeenCalledTimes(1);
  });

  it("offers Archive and Snooze otherwise", () => {
    render(toolbar());
    expect(screen.getByRole("button", { name: "Archive" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Put back" })).toBeNull();
  });
});

describe("ListToolbar on a phone", () => {
  it("lets its buttons wrap so the search field keeps its own row", () => {
    const { container } = render(toolbar({ selectedCount: 0 }));
    expect(container.querySelector(".mail-list-toolbar")?.className).toContain(
      "max-sm:flex-wrap",
    );
  });
});

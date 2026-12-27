/** @vitest-environment jsdom */

import React from "react";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ThreadRowActions } from "./ThreadRowActions";

(globalThis as { React?: typeof React }).React = React;

afterEach(cleanup);

describe("ThreadRowActions", () => {
  it("offers only Put back for a mail in Trash or Spam", () => {
    const onAction = vi.fn();
    render(<ThreadRowActions onAction={onAction} putBack />);
    expect(screen.queryByRole("button", { name: "Archive" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Snooze" })).toBeNull();
    expect(screen.getAllByRole("button")).toHaveLength(1);
    fireEvent.click(screen.getByRole("button", { name: "Put back" }));
    expect(onAction).toHaveBeenCalledWith("putBack");
  });

  it("keeps Archive, Snooze and Delete for other mail", () => {
    render(<ThreadRowActions onAction={() => {}} />);
    expect(screen.getAllByRole("button").map((b) => b.ariaLabel)).toEqual([
      "Archive",
      "Snooze",
      "Delete",
    ]);
  });
});

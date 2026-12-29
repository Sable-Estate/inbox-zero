/** @vitest-environment jsdom */

import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { FolderListProblemNote } from "./FolderListProblemNote";

vi.mock("@lingui/react/macro", () => ({
  Trans: ({ children }: { children: unknown }) => children,
}));

afterEach(cleanup);

describe("FolderListProblemNote", () => {
  it("says a later page failed and tries again", () => {
    const onRetry = vi.fn();
    render(<FolderListProblemNote problem="more" onRetry={onRetry} />);
    expect(screen.getByRole("alert").textContent).toContain("load more");
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(onRetry).toHaveBeenCalledOnce();
  });

  it("says the list could not be renewed", () => {
    render(<FolderListProblemNote problem="stale" onRetry={vi.fn()} />);
    expect(screen.getByRole("alert").textContent).toContain("out of date");
  });

  it("shows nothing when all is well", () => {
    render(<FolderListProblemNote problem={undefined} onRetry={vi.fn()} />);
    expect(screen.queryByRole("alert")).toBeNull();
  });
});

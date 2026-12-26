/** @vitest-environment jsdom */

import React from "react";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { TagChip, tagChipElements } from "@/components/tags/TagChips";

(globalThis as { React?: typeof React }).React = React;

afterEach(cleanup);

describe("TagChip", () => {
  it("a suggestion has a dotted edge; a press accepts it and its x refuses it", () => {
    const onAccept = vi.fn();
    const onRemove = vi.fn();
    const { container } = render(
      <TagChip
        onAccept={onAccept}
        onRemove={onRemove}
        tag={{ id: "t1", name: "Acme", kind: "company", suggested: true }}
      />,
    );
    expect(container.querySelector("[data-suggested]")?.className).toContain(
      "before:border-dashed",
    );
    fireEvent.click(
      screen.getByRole("button", {
        name: "Accept Acme, customer or supplier tag, suggested",
      }),
    );
    expect(onAccept).toHaveBeenCalledOnce();
    fireEvent.click(screen.getByRole("button", { name: "Refuse tag Acme" }));
    expect(onRemove).toHaveBeenCalledOnce();
  });

  it("an accepted tag has a solid edge and an x that removes it", () => {
    const onRemove = vi.fn();
    const { container } = render(
      <TagChip
        onRemove={onRemove}
        tag={{ id: "t1", name: "Plan", kind: "project" }}
      />,
    );
    expect(container.querySelector("[data-suggested]")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Remove tag Plan" }));
    expect(onRemove).toHaveBeenCalledOnce();
  });

  it("a tag that comes from a project has no x", () => {
    render(
      <TagChip
        onRemove={vi.fn()}
        tag={{ name: "Case 7", kind: "legal", derived: true }}
      />,
    );
    expect(screen.queryByRole("button")).toBeNull();
  });

  it("kind and suggested are read aloud", () => {
    render(
      <TagChip
        onAccept={vi.fn()}
        tag={{ id: "t", name: "Acme", kind: "company", suggested: true }}
      />,
    );
    expect(
      screen.getByRole("button", {
        name: "Accept Acme, customer or supplier tag, suggested",
      }),
    ).toBeTruthy();
    cleanup();
    render(<TagChip tag={{ id: "t", name: "Plan", kind: "project" }} />);
    expect(screen.getByText("Plan, project tag")).toBeTruthy();
  });

  it("a row shows two chips and +2 for the rest", () => {
    const tags = ["a", "b", "c", "d"].map((id) => ({
      id,
      name: `T${id}`,
      kind: "topic" as const,
    }));
    render(<div>{tagChipElements(tags)}</div>);
    expect(screen.getByText("Ta")).toBeTruthy();
    expect(screen.getByText("Tb")).toBeTruthy();
    expect(screen.queryByText("Tc")).toBeNull();
    expect(screen.getByText("+2")).toBeTruthy();
  });
});

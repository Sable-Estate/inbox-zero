/** @vitest-environment jsdom */

import React from "react";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TagPicker } from "@/components/tags/TagPicker";
import type { TagPlace } from "@/utils/engine/tags/place-types";

(globalThis as { React?: typeof React }).React = React;

const mocks = vi.hoisted(() => ({
  pressTag: vi.fn(),
  pressNewTag: vi.fn(),
  read: { tags: {} as Record<string, unknown[]>, unavailable: [] as string[] },
}));

vi.mock("@/components/tags/tag-actions", () => ({
  pressTag: mocks.pressTag,
  pressNewTag: mocks.pressNewTag,
  renameTag: vi.fn(),
  deleteTag: vi.fn(),
}));
vi.mock("@/components/tags/use-tags", async () => {
  const actual = await vi.importActual<
    typeof import("@/components/tags/use-tags")
  >("@/components/tags/use-tags");
  return {
    ...actual,
    fetchPlaceValues: vi.fn(),
    useTagMenu: () => ({
      loaded: true,
      enabled: true,
      stale: false,
      mailAfter: {},
      tags: [
        { id: "t1", name: "Acme", kind: "company" },
        { id: "t2", name: "Case 7", kind: "legal" },
      ],
    }),
  };
});
vi.mock("@/components/tags/use-tag-text", () => ({
  useTagContext: () => ({ text: {}, mutate: vi.fn() }),
}));
vi.mock("swr", () => ({
  default: () => ({
    data: Object.fromEntries(
      Object.entries(mocks.read.tags).map(([key, tags]) => [
        key,
        { tags, available: true },
      ]),
    ),
  }),
}));
vi.mock("@/hooks/use-mobile", () => ({ useIsMobile: () => false }));

class MockResizeObserver {
  observe() {}
  unobserve() {}
  disconnect() {}
}
vi.stubGlobal("ResizeObserver", MockResizeObserver);
if (!HTMLElement.prototype.scrollIntoView) {
  HTMLElement.prototype.scrollIntoView = () => {};
}

const places: TagPlace[] = [
  { kind: "email", emailAccountId: "a", threadId: "1" },
  { kind: "email", emailAccountId: "b", threadId: "2" },
];

describe("TagPicker", () => {
  beforeEach(() => {
    mocks.pressTag.mockReset().mockResolvedValue(undefined);
    mocks.pressNewTag.mockReset().mockResolvedValue(undefined);
    mocks.read.tags = {
      "email:a:1": [{ id: "t1", name: "Acme", kind: "company" }],
      "email:b:2": [
        { id: "t1", name: "Acme", kind: "company" },
        { id: "t2", name: "Case 7", kind: "legal" },
      ],
    };
  });
  afterEach(cleanup);

  it("says how many of the selected emails it covers when some can't take a tag", () => {
    render(<TagPicker onClose={vi.fn()} places={places} selectedCount={10} />);
    expect(
      screen.getByText("Tags 2 of 10: older emails can't have tags yet"),
    ).toBeTruthy();
  });

  it("says nothing extra when the picker covers the whole selection", () => {
    render(<TagPicker onClose={vi.fn()} places={places} selectedCount={2} />);
    expect(screen.queryByText(/older emails can't have tags/)).toBeNull();
  });

  it("a check when all selected have the tag, a dash when only some do", () => {
    render(<TagPicker onClose={vi.fn()} places={places} />);
    const acme = screen.getByRole("option", { name: /Acme/ });
    const case7 = screen.getByRole("option", { name: /Case 7/ });
    expect(acme.getAttribute("aria-checked")).toBe("true");
    expect(case7.getAttribute("aria-checked")).toBe("mixed");
  });

  it("a press puts it on for all, or takes it off when all have it; the picker stays open", async () => {
    const onClose = vi.fn();
    render(<TagPicker onClose={onClose} places={places} />);
    fireEvent.click(screen.getByRole("option", { name: /Case 7/ }));
    await waitFor(() => expect(mocks.pressTag).toHaveBeenCalledTimes(1));
    expect(mocks.pressTag.mock.calls[0][0]).toMatchObject({
      places,
      tag: { id: "t2" },
      state: "on",
    });
    fireEvent.click(screen.getByRole("option", { name: /Acme/ }));
    await waitFor(() => expect(mocks.pressTag).toHaveBeenCalledTimes(2));
    expect(mocks.pressTag.mock.calls[1][0]).toMatchObject({ state: "off" });
    expect(onClose).not.toHaveBeenCalled();
  });

  it("an unknown name gives four rows; one press makes the tag and puts it on", async () => {
    render(<TagPicker onClose={vi.fn()} places={places} />);
    fireEvent.change(screen.getByPlaceholderText("Search or make a tag"), {
      target: { value: "Brand new" },
    });
    for (const label of [
      "New project",
      "Legal",
      "Customer or supplier",
      "Topic",
    ])
      expect(screen.getByText(label)).toBeTruthy();
    fireEvent.click(screen.getByText("Customer or supplier"));
    await waitFor(() => expect(mocks.pressNewTag).toHaveBeenCalledTimes(1));
    expect(mocks.pressNewTag.mock.calls[0][0]).toMatchObject({
      name: "Brand new",
      kind: "company",
      places,
    });
  });

  it("Rename and Delete of a tag do not press it", async () => {
    render(<TagPicker onClose={vi.fn()} places={places} />);
    const menu = screen.getByRole("button", { name: "Tag options for Acme" });
    fireEvent.pointerDown(menu, { button: 0, ctrlKey: false });
    fireEvent.click(menu);
    const rename = await screen.findByRole("menuitem", { name: "Rename" });
    fireEvent.click(rename);
    expect(mocks.pressTag).not.toHaveBeenCalled();
  });

  it("a known name offers no new tag", () => {
    render(<TagPicker onClose={vi.fn()} places={places} />);
    fireEvent.change(screen.getByPlaceholderText("Search or make a tag"), {
      target: { value: "acme" },
    });
    expect(screen.queryByText("New project")).toBeNull();
    expect(screen.getByText("Acme")).toBeTruthy();
  });
});

/** @vitest-environment jsdom */

import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SavedOutputText } from "./saved-output-text";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("SavedOutputText", () => {
  it("does not render a <script> tag from raw HTML", () => {
    const { container } = render(
      <SavedOutputText text={"Before\n<script>alert(1)</script>\nAfter"} />,
    );
    expect(container.querySelector("script")).toBeNull();
    expect(screen.getByText(/Before/)).toBeTruthy();
    expect(screen.getByText(/After/)).toBeTruthy();
  });

  it("does not render an onerror attribute from raw HTML", () => {
    const { container } = render(
      <SavedOutputText text={'<img src="x" onerror="alert(1)">'} />,
    );
    expect(container.querySelector("img, [onerror]")).toBeNull();
  });

  it("never loads a markdown image, showing only its alt text", () => {
    const { container } = render(
      <SavedOutputText text="![a tracking pixel](https://evil.example/track.png)" />,
    );
    expect(container.querySelector("img")).toBeNull();
    expect(screen.getByText("a tracking pixel")).toBeTruthy();
  });

  it("does not render a javascript: link as clickable", () => {
    const { container } = render(
      <SavedOutputText text="[click me](javascript:alert(1))" />,
    );
    expect(container.querySelector("a")).toBeNull();
    expect(screen.getByText(/click me/)).toBeTruthy();
  });

  it("does not render a data: link as clickable", () => {
    const { container } = render(
      <SavedOutputText text="[open](data:text/html,<script>alert(1)</script>)" />,
    );
    expect(container.querySelector("a")).toBeNull();
  });

  it("shows the full address of a safe http link before it opens", async () => {
    const open = vi.spyOn(window, "open").mockReturnValue(null);
    render(<SavedOutputText text="[Google](https://google.com/search?q=a)" />);

    fireEvent.click(screen.getByText("Google"));

    expect(
      await screen.findByText("https://google.com/search?q=a"),
    ).toBeTruthy();
    expect(open).not.toHaveBeenCalled();

    fireEvent.click(screen.getByText("Open link"));
    expect(open).toHaveBeenCalledWith(
      "https://google.com/search?q=a",
      "_blank",
      "noreferrer",
    );
  });

  it.each([
    ["inline", 'Hi <b class="x">bold</b> <u>line</u>'],
    ["a block", '<div style="position:fixed">over the page</div>'],
    ["a form", '<form action="https://evil.example"><input name="q"></form>'],
    ["a details block", "<details open><summary>More</summary>Text</details>"],
  ])("makes no element of raw HTML: %s", (_name, text) => {
    const { container } = render(<SavedOutputText text={text} />);

    expect(
      container.querySelector("b, u, form, input, details, summary, [style]"),
    ).toBeNull();
    expect(container.textContent?.trim()).toBe(text);
  });

  it("keeps List<String> readable", () => {
    const { container } = render(
      <SavedOutputText text="Return a List<String> or a Map<String, Foo> **here**." />,
    );

    expect(container.textContent?.trim()).toBe(
      "Return a List<String> or a Map<String, Foo> here.",
    );
  });
});

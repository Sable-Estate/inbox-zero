/** @vitest-environment jsdom */

import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { SavedOutputText } from "./saved-output-text";

afterEach(() => {
  cleanup();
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
    expect(container.innerHTML).not.toContain("onerror");
    expect(container.querySelector("img[onerror]")).toBeNull();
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

  it("renders a safe http link as a real, safely-attributed anchor", () => {
    render(<SavedOutputText text="[Google](https://google.com)" />);
    const link = screen.getByRole("link", { name: "Google" });
    expect(link.getAttribute("href")).toBe("https://google.com/");
    expect(link.getAttribute("target")).toBe("_blank");
    expect(link.getAttribute("rel")).toBe("noopener noreferrer");
  });
});

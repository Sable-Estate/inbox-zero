// @vitest-environment jsdom

import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("@lingui/react/macro", () => ({
  useLingui: () => ({
    t: (strings: TemplateStringsArray) => strings.join(""),
  }),
}));

import { SearchBar } from "./SearchBar";

afterEach(cleanup);

describe("bulk unsubscribe search", () => {
  it("has a name for the field", () => {
    render(<SearchBar onSearch={vi.fn()} />);
    expect(
      screen.getByRole("textbox", { name: "Search senders" }),
    ).toBeTruthy();
  });
});

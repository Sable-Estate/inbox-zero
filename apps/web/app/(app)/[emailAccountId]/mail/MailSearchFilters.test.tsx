/** @vitest-environment jsdom */

import React from "react";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MailSearchFiltersForm } from "./MailSearchFilters";

(globalThis as { React?: typeof React }).React = React;

vi.stubGlobal(
  "ResizeObserver",
  class {
    observe() {}
    unobserve() {}
    disconnect() {}
  },
);

afterEach(cleanup);

describe("MailSearchFiltersForm on a phone", () => {
  it("stacks each field under its label and lets the date and size fields take the width", () => {
    render(
      <MailSearchFiltersForm
        filterDraft=""
        onSearch={() => {}}
        searchFolders={[]}
        searchLabels={[]}
        searchVariant="gmail"
      />,
    );
    const date = screen.getByLabelText("Date");
    expect(date.parentElement?.className).toContain("grid-cols-1");
    expect(date.parentElement?.className).toContain("sm:grid-cols-");
    const size = screen.getByLabelText("Size amount");
    expect(size.parentElement?.className).toContain("grid-cols-[");
    expect(size.parentElement?.className).not.toContain("auto]_");
    const field = screen.getByLabelText("From").parentElement;
    expect(field?.className).toContain("sm:grid-cols-[7.25rem");
    expect(field?.className).not.toMatch(/(^| )grid-cols-\[7\.25rem/);
  });
});

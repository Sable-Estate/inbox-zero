// @vitest-environment jsdom

import { render } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { ConversionAnalyticsScript } from "./ConversionAnalytics";

vi.hoisted(() => {
  process.env.EMAIL_TEST_SINK = "catch-all@example.test";
});

describe("ConversionAnalyticsScript", () => {
  it("renders a client component that imports env with the test sink set", () => {
    const { container } = render(<ConversionAnalyticsScript />);

    expect(container).toBeTruthy();
  });
});

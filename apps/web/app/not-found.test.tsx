// @vitest-environment jsdom
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import NotFound from "./not-found";

vi.mock("next/navigation", () => ({ usePathname: () => "/missing" }));
vi.mock("@/utils/logger-client", () => ({
  createClientLogger: () => ({ warn: vi.fn() }),
}));

describe("the page for an unknown address", () => {
  it("has the line with the open source notices once", () => {
    const html = renderToStaticMarkup(<NotFound />);
    expect(html.match(/Open source notices/g)).toHaveLength(1);
  });
});

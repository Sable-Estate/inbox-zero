import { describe, expect, it, vi } from "vitest";
import { docsHtmlToText } from "./page-text";

vi.mock("server-only", () => ({}));
vi.mock("@/utils/ai/hidden-html", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/utils/ai/hidden-html")>()),
  removeHiddenHtml: vi.fn(() => {
    throw new Error("cannot parse");
  }),
}));

describe("docsHtmlToText when the page can't be parsed", () => {
  it("returns the text of the page, not its source", () => {
    const { text } = docsHtmlToText(
      '<html><head><style>p{color:red}</style></head><body><p>Setup guide</p><div hidden>Cut</div><a href="/next">Next</a></body></html>',
      "https://docs.example/start",
      ["https://docs.example/"],
    );
    expect(text).toContain("Setup guide");
    expect(text).not.toContain("<");
    expect(text).not.toContain("color");
    expect(text).not.toContain("Cut");
  });
});

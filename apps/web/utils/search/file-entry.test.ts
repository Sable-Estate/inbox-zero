import { describe, expect, it } from "vitest";
import { truncateSnippet } from "@/utils/search/file-entry";

describe("truncateSnippet", () => {
  it("leaves a short text whole, with its spaces tidied", () => {
    expect(truncateSnippet("  a   short\n line ")).toBe("a short line");
  });

  it("cuts a long text at a word boundary and ends it with an ellipsis", () => {
    const text = Array.from({ length: 80 }, () => "harbor").join(" ");
    const cut = truncateSnippet(text);
    expect(cut.endsWith("…")).toBe(true);
    expect(cut.length).toBeLessThanOrEqual(200);
    const words = cut.slice(0, -1).split(" ");
    expect(words.every((word) => word === "harbor")).toBe(true);
  });

  it("cuts a word longer than the limit where it must", () => {
    const cut = truncateSnippet("x".repeat(300));
    expect(cut).toBe(`${"x".repeat(199)}…`);
  });
});

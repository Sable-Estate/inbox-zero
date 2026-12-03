import { describe, expect, it } from "vitest";
import { extractionTypeFor } from "@/utils/mcp/read-attachment";

describe("extractionTypeFor", () => {
  it("reads PDF, Word and text files, even when Outlook says octet-stream", () => {
    expect(extractionTypeFor("a.pdf", "application/octet-stream")).toBe(
      "application/pdf",
    );
    expect(extractionTypeFor("a.DOCX", "application/octet-stream")).toContain(
      "wordprocessingml",
    );
    expect(extractionTypeFor("a.csv", "application/octet-stream")).toBe(
      "text/plain",
    );
    expect(extractionTypeFor("a", "text/html")).toBe("text/plain");
  });
  it("does not pretend to read images or Excel", () => {
    expect(extractionTypeFor("a.png", "image/png")).toBeNull();
    expect(extractionTypeFor("a.xlsx", "application/octet-stream")).toBeNull();
  });
});

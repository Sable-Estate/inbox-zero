import { describe, expect, it } from "vitest";
import {
  buildSearchQueryText,
  hasServerCriteria,
  parseSearchQuery,
  removeSearchWord,
} from "./search-words";

describe("parseSearchQuery", () => {
  it("reads from:dana has:file in:work", () => {
    expect(parseSearchQuery("from:dana has:file in:work")).toEqual({
      text: "",
      words: [
        { key: "from", value: "dana" },
        { key: "has", value: "file" },
        { key: "in", value: "work" },
      ],
    });
  });

  it("keeps plain text around the words", () => {
    expect(parseSearchQuery("lease from:dana has:file")).toEqual({
      text: "lease",
      words: [
        { key: "from", value: "dana" },
        { key: "has", value: "file" },
      ],
    });
  });

  it("an unknown word before a colon stays text", () => {
    expect(parseSearchQuery("foo:bar hello")).toEqual({
      text: "foo:bar hello",
      words: [],
    });
    expect(parseSearchQuery("has:attachment")).toEqual({
      text: "has:attachment",
      words: [],
    });
    expect(parseSearchQuery("from:")).toEqual({ text: "from:", words: [] });
  });

  it("reads before: and after: dates and keeps invalid dates as text", () => {
    expect(parseSearchQuery("before:2026-12-01 after:2026-11-01")).toEqual({
      text: "",
      words: [
        { key: "before", value: "2026-12-01" },
        { key: "after", value: "2026-11-01" },
      ],
    });
    expect(parseSearchQuery("before:someday")).toEqual({
      text: "before:someday",
      words: [],
    });
  });

  it("a bare year or year-month stays text, not a date word", () => {
    expect(parseSearchQuery("before:2026 after:2026-03")).toEqual({
      text: "before:2026 after:2026-03",
      words: [],
    });
    expect(parseSearchQuery("after:2026-03-01T09:00")).toEqual({
      text: "",
      words: [{ key: "after", value: "2026-03-01T09:00" }],
    });
  });

  it("is case insensitive about the word names", () => {
    expect(parseSearchQuery("FROM:dana HAS:FILE")).toEqual({
      text: "",
      words: [
        { key: "from", value: "dana" },
        { key: "has", value: "FILE" },
      ],
    });
  });

  it("hasServerCriteria is false for only in: or has: words", () => {
    expect(hasServerCriteria(parseSearchQuery("in:work has:file"))).toBe(false);
    expect(hasServerCriteria(parseSearchQuery("from:dana"))).toBe(true);
    expect(hasServerCriteria(parseSearchQuery("lease"))).toBe(true);
    expect(hasServerCriteria(parseSearchQuery(""))).toBe(false);
  });
});

describe("removeSearchWord", () => {
  it("removes one chip and keeps the rest of the search", () => {
    expect(removeSearchWord("lease from:dana has:file", 0)).toBe(
      "has:file lease",
    );
    expect(removeSearchWord("lease from:dana has:file", 1)).toBe(
      "from:dana lease",
    );
  });

  it("removing the last word leaves the text", () => {
    expect(removeSearchWord("from:dana", 0)).toBe("");
  });

  it("buildSearchQueryText round-trips a parsed query", () => {
    const parsed = parseSearchQuery("lease from:dana in:work");
    expect(buildSearchQueryText(parsed.text, parsed.words)).toBe(
      "from:dana in:work lease",
    );
  });
});

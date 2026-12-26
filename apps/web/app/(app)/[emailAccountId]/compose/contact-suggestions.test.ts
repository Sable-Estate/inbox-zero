import { describe, expect, it } from "vitest";
import { mergeContactSuggestions } from "./contact-suggestions";

describe("mergeContactSuggestions", () => {
  it("keeps local ranking, dedupes API addresses ignoring case, excludes selected and caps", () => {
    expect(
      mergeContactSuggestions(
        [
          { emailAddress: "local@example.com", name: "Local" },
          { emailAddress: "both@example.com", name: "Cached" },
        ],
        [],
        [
          { emailAddress: "BOTH@example.com", name: "API" },
          { emailAddress: "api@example.com", name: "API only" },
          { emailAddress: "selected@example.com" },
        ],
        new Set(["selected@example.com"]),
      ),
    ).toEqual([
      { emailAddress: "local@example.com", name: "Local" },
      { emailAddress: "both@example.com", name: "Cached" },
      { emailAddress: "api@example.com", name: "API only" },
    ]);
    expect(
      mergeContactSuggestions(
        Array.from({ length: 20 }, (_, i) => ({
          emailAddress: `${i}@example.com`,
        })),
        [],
        [],
        new Set(),
      ),
    ).toHaveLength(6);
  });

  it("caps local suggestions at six while preserving the eight-result merged and API-only caps", () => {
    const local = Array.from({ length: 10 }, (_, i) => ({
      emailAddress: `local${i}@example.com`,
    }));
    const api = Array.from({ length: 10 }, (_, i) => ({
      emailAddress: `api${i}@example.com`,
    }));
    expect(mergeContactSuggestions(local, [], api, new Set())).toEqual([
      ...local.slice(0, 6),
      ...api.slice(0, 2),
    ]);
    expect(mergeContactSuggestions([], [], api, new Set())).toEqual(
      api.slice(0, 8),
    );
  });

  it("suggestions: order, no double, engine slow or off", () => {
    const local = [{ emailAddress: "local@example.com", name: "Local" }];
    const engine = [
      { emailAddress: "Local@example.com", name: "Engine copy" },
      { emailAddress: "written@example.com", name: "Written" },
      { emailAddress: "saved@example.com", name: "Saved" },
    ];
    const api = [
      { emailAddress: "WRITTEN@example.com", name: "Live copy" },
      { emailAddress: "live@example.com", name: "Live" },
    ];
    expect(
      mergeContactSuggestions(local, engine, api, new Set()).map(
        (c) => c.emailAddress,
      ),
    ).toEqual([
      "local@example.com",
      "written@example.com",
      "saved@example.com",
      "live@example.com",
    ]);
    // engine slow or off: the same list as before it existed
    expect(mergeContactSuggestions(local, [], api, new Set())).toEqual([
      local[0],
      api[0],
      api[1],
    ]);
    // eight rows, as now
    const many = Array.from({ length: 12 }, (_, i) => ({
      emailAddress: `e${i}@example.com`,
    }));
    expect(mergeContactSuggestions(local, many, api, new Set())).toHaveLength(
      8,
    );
    // what is already chosen is left out
    expect(
      mergeContactSuggestions(
        local,
        engine,
        api,
        new Set(["written@example.com"]),
      )
        .map((c) => c.emailAddress)
        .includes("written@example.com"),
    ).toBe(false);
  });
});

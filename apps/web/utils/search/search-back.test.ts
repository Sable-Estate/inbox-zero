import { describe, expect, it } from "vitest";
import { searchBackAddress } from "./search-back";

describe("searchBackAddress", () => {
  it("accepts a search address of this app", () => {
    expect(searchBackAddress("/account-work/search?q=lease&kind=email")).toBe(
      "/account-work/search?q=lease&kind=email",
    );
  });

  it.each([
    null,
    "",
    "https://other.example/account-work/search?q=a",
    "//other.example/account-work/search",
    "/\\other.example/search",
    "/account-work/mail?thread-id=t1",
    "javascript:alert(1)",
    "/account-work/searchable",
    "/account\twork/search",
    "/account-work/search?q=a\nb",
    "/account-work/search?q=a\rb",
    "/account-work/search\t",
    "/a/b//search",
    "//search",
    "/account.work/search",
    "https://other.example/account-work/search",
  ])("refuses %s", (value) => {
    expect(searchBackAddress(value)).toBeNull();
  });
});

import { describe, expect, it } from "vitest";
import {
  isPopOutWindow,
  readAccountNumber,
  readMailboxAddress,
} from "./selectors";

describe("readMailboxAddress", () => {
  it.each([
    ["Inbox (2) - person@example.com - Gmail", "person@example.com"],
    [
      "Invoice for client@other.example - person@example.com - Gmail",
      "person@example.com",
    ],
    [
      "Re: a.b@x.org, c@y.org - Person.Name@Example.com - Gmail",
      "person.name@example.com",
    ],
  ])("takes the mailbox from the end of %j", (title, expected) => {
    document.title = title;
    expect(readMailboxAddress(document)).toBe(expected);
  });

  it("reads the account button when the title has none", () => {
    document.title = "Gmail";
    document.body.innerHTML =
      '<a aria-label="Google Account: Person (person@example.com)"></a>';
    expect(readMailboxAddress(document)).toBe("person@example.com");
  });

  it("takes nothing from an address that is only in the subject", () => {
    document.title = "Invoice for client@other.example - Gmail";
    document.body.innerHTML = "";
    expect(readMailboxAddress(document)).toBeNull();
  });
});

describe("pop-out windows", () => {
  it("reads the account number from the address", () => {
    expect(readAccountNumber("/mail/u/1/")).toBe("1");
    expect(readAccountNumber("/mail/u/12")).toBe("12");
    expect(readAccountNumber("/mail/")).toBeNull();
  });

  it("knows a pop-out window", () => {
    expect(isPopOutWindow("?view=btop&ver=x")).toBe(true);
    expect(isPopOutWindow("?view=cm&fs=1")).toBe(true);
    expect(isPopOutWindow("?view=pt")).toBe(true);
    expect(isPopOutWindow("")).toBe(false);
    expect(isPopOutWindow("?ui=2")).toBe(false);
  });
});

import { describe, expect, it } from "vitest";
import { parseInstanceUrl } from "@/utils/crm/salesforce/host";

describe("parseInstanceUrl", () => {
  it("accepts Salesforce's own domains", () => {
    expect(parseInstanceUrl("https://acme.my.salesforce.com")).toBe(
      "https://acme.my.salesforce.com",
    );
    expect(parseInstanceUrl("https://acme.sandbox.my.salesforce.com/")).toBe(
      "https://acme.sandbox.my.salesforce.com",
    );
    expect(parseInstanceUrl("https://eu1.force.com")).toBe(
      "https://eu1.force.com",
    );
  });

  it.each([
    "https://salesforce.com.evil.test",
    "https://evilsalesforce.com",
    "https://evil.test/.salesforce.com",
    "https://acme.my.salesforce.com@evil.test",
    "http://acme.my.salesforce.com",
    "https://acme.my.salesforce.com:8443",
    "https://user:pw@acme.my.salesforce.com",
    "https://127.0.0.1",
    "not a url",
    "",
  ])("refuses %s", (value) => {
    expect(() => parseInstanceUrl(value)).toThrow();
  });
});

import { describe, expect, it } from "vitest";
import {
  escapeSoql,
  escapeSoqlLike,
  escapeSosl,
  findByEmailQuery,
  findByNameQuery,
  soslQuery,
} from "@/utils/crm/salesforce/soql";

describe("escaping", () => {
  it("escapes quotes and backslashes for SOQL", () => {
    expect(escapeSoql(`O'Brien \\ x`)).toBe(`O\\'Brien \\\\ x`);
    expect(escapeSoql("a\nb")).toBe("a\\nb");
  });

  it("removes SOSL reserved signs", () => {
    const out = escapeSosl(`Smith & {Sons} (2) "x" ?*:-+!^~[]|`);
    expect(out).not.toMatch(/[&|!(){}[\]^~*:+"'?-]/);
    expect(out).toContain("Smith");
  });
});

describe("wildcards", () => {
  it("keeps _ and % plain in an equality and escapes them inside LIKE", () => {
    expect(findByEmailQuery("Contact", "john_doe@acme.test")).toContain(
      "Email = 'john_doe@acme.test'",
    );
    expect(escapeSoqlLike("50%_off")).toBe("50\\%\\_off");
    expect(findByNameQuery("Contact", "a_b")).toContain("LIKE '%a\\_b%'");
  });
});

describe("templates", () => {
  it("never lets a name close the string literal", () => {
    const q = findByNameQuery("Contact", `x' OR Name != '`);
    expect(q).toContain(`LIKE '%x\\' OR Name != \\'%'`);
  });

  it("puts an address inside a literal", () => {
    expect(findByEmailQuery("Lead", `a'b@x.test`)).toContain(
      `Email = 'a\\'b@x.test'`,
    );
  });

  it("wraps SOSL words in braces after cleaning", () => {
    const q = soslQuery("Acme} RETURNING User(Id)", {
      Account: ["Id", "Name"],
    });
    expect(q.startsWith("FIND {")).toBe(true);
    expect(q.match(/\{/g)).toHaveLength(1);
    expect(q).not.toContain("User(");
  });
});

describe("SOSL operators typed by a person", () => {
  it("quotes AND, OR and NOT so they are plain terms", () => {
    const query = soslQuery("Smith and Sons OR NOT x", { Account: ["Id"] });
    expect(query).toContain('{Smith "and" Sons "OR" "NOT" x}');
  });

  it("leaves words that only contain an operator alone", () => {
    expect(soslQuery("Android Order", { Account: ["Id"] })).toContain(
      "{Android Order}",
    );
  });
});

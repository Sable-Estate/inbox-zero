import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const WEB_ROOT = path.join(import.meta.dirname, "..");
const source = fs.readFileSync(
  path.join(WEB_ROOT, "app/not-found.tsx"),
  "utf8",
);

describe("not-found page", () => {
  it("links to no old product site", () => {
    const links = [...source.matchAll(/href=\{?"([^"]+)"/g)].map(
      (match) => match[1],
    );
    expect(links.length).toBeGreaterThan(0);
    for (const link of links) {
      expect(link.startsWith("/"), link).toBe(true);
      expect(link, link).not.toMatch(/getinboxzero|inboxzero/i);
    }
    expect(source).not.toMatch(/\bInbox Zero\b/i);
    expect(source).not.toMatch(/getinboxzero/i);
  });
});

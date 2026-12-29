import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

describe("the app's viewport", () => {
  it("lets people zoom with two fingers", () => {
    const source = readFileSync(
      join(import.meta.dirname, "layout.tsx"),
      "utf8",
    );
    const viewport = source.slice(
      source.indexOf("export const viewport"),
      source.indexOf("};", source.indexOf("export const viewport")),
    );
    expect(viewport).toContain('width: "device-width"');
    expect(viewport).not.toMatch(/userScalable:\s*false/);
    expect(viewport).not.toMatch(/maximumScale/);
    expect(viewport).not.toMatch(/minimumScale/);
  });
});

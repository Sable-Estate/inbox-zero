import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

// The fake engine once shared wrong names with our client, so every test was
// green. Each call of the client must be tried at least once against the
// engine stand-in, which has no fake of ours in between.
describe("engine client calls and the stand-in tests", () => {
  it("every exported call is used by at least one *stub.test.ts file", () => {
    const client = readFileSync(join(import.meta.dirname, "client.ts"), "utf8");
    const calls = [
      ...client.matchAll(/^export (?:async )?function (\w+)/gm),
    ].map((m) => m[1]);
    expect(calls.length).toBeGreaterThan(20);

    const stubTests = stubTestFiles(join(import.meta.dirname, "../.."))
      .map((file) => readFileSync(file, "utf8"))
      .join("\n");
    const unused = calls.filter(
      (name) => !new RegExp(`\\b${name}\\(`).test(stubTests),
    );
    expect(unused).toEqual([]);
  });
});

function stubTestFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    if (name === "node_modules" || name.startsWith(".")) return [];
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return stubTestFiles(path);
    return name.endsWith("stub.test.ts") ? [path] : [];
  });
}

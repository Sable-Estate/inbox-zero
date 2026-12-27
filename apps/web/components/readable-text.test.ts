import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const FAINT_TEXT = /text-muted-foreground\/(60|70)\b/;

describe("muted text", () => {
  it("is never faded below readable contrast in light mode", () => {
    const offenders = ["app", "components"]
      .flatMap((dir) => sourceFiles(join(process.cwd(), dir)))
      .filter((file) => FAINT_TEXT.test(readFileSync(file, "utf8")));
    expect(offenders.map((file) => file.replace(process.cwd(), ""))).toEqual(
      [],
    );
  });
});

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return sourceFiles(path);
    return /\.tsx$/.test(name) && !/\.test\./.test(name) ? [path] : [];
  });
}

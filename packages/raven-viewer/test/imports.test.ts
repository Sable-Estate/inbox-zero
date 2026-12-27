import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const root = path.resolve(import.meta.dirname, "..");
const packageJson = JSON.parse(
  readFileSync(path.join(root, "package.json"), "utf8"),
);
const allowedPackages = new Set(Object.keys(packageJson.dependencies ?? {}));
const CONTRACT = "apps/web/utils/mcp/mail-client-contract";

function sourceFiles(directory: string): string[] {
  return readdirSync(directory).flatMap((name) => {
    const full = path.join(directory, name);
    if (statSync(full).isDirectory())
      return name === "node_modules" || name === "dist" || name === "shots"
        ? []
        : sourceFiles(full);
    return /\.(ts|tsx|mjs)$/.test(name) && !/\.test\./.test(name) ? [full] : [];
  });
}

function importsOf(file: string) {
  const text = readFileSync(file, "utf8");
  const found: { specifier: string; typeOnly: boolean }[] = [];
  for (const match of text.matchAll(
    /^\s*(?:import|export)\s+(type\s+)?(?:[^'"]*?\sfrom\s+)?["']([^"']+)["']/gm,
  ))
    found.push({ specifier: match[2], typeOnly: Boolean(match[1]) });
  for (const match of text.matchAll(/\bimport\(\s*["']([^"']+)["']\s*\)/g))
    found.push({ specifier: match[1], typeOnly: false });
  return found;
}

describe("the viewer is its own package", () => {
  const files = [
    ...sourceFiles(path.join(root, "src")),
    ...sourceFiles(path.join(root, "demo")),
    path.join(root, "build.mjs"),
  ];

  it("has source files to check", () => {
    expect(files.length).toBeGreaterThan(15);
  });

  it("imports nothing from other packages or apps of the repository, except types of the contract", () => {
    const offences: string[] = [];
    for (const file of files) {
      for (const { specifier, typeOnly } of importsOf(file)) {
        if (specifier.startsWith("node:")) continue;
        if (specifier.startsWith(".")) {
          const target = path.resolve(path.dirname(file), specifier);
          if (target.startsWith(root)) continue;
          const relative = path.relative(path.resolve(root, "../.."), target);
          if (!(typeOnly && relative === CONTRACT))
            offences.push(`${path.relative(root, file)}: ${specifier}`);
          continue;
        }
        const name = specifier.startsWith("@")
          ? specifier.split("/").slice(0, 2).join("/")
          : specifier.split("/")[0];
        const devOnly = ["esbuild", "playwright-core"].includes(name);
        const inDemoOrBuild = /demo|build\.mjs/.test(file);
        if (!allowedPackages.has(name) && !(devOnly && inDemoOrBuild))
          offences.push(`${path.relative(root, file)}: ${specifier}`);
      }
    }
    expect(offences).toEqual([]);
  });

  it("takes only types from the contract, so nothing of the server is built in", () => {
    const value: string[] = [];
    for (const file of files)
      for (const { specifier, typeOnly } of importsOf(file))
        if (specifier.includes("apps/web") && !typeOnly) value.push(file);
    expect(value).toEqual([]);
  });
});

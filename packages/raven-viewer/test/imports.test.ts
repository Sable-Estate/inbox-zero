import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const root = path.resolve(import.meta.dirname, "..");
const packageJson = JSON.parse(
  readFileSync(path.join(root, "package.json"), "utf8"),
);
const allowedPackages = new Set(Object.keys(packageJson.dependencies ?? {}));
const devPackages = new Set(Object.keys(packageJson.devDependencies ?? {}));
const CONTRACT = "apps/web/utils/mcp/mail-client-contract";

const CODE = /\.(?:[cm]?[jt]sx?)$/;

/** Every code file of the package: source, tests, demo and build files. */
function sourceFiles(directory: string): string[] {
  return readdirSync(directory).flatMap((name) => {
    const full = path.join(directory, name);
    if (statSync(full).isDirectory())
      return ["node_modules", "dist", "shots"].includes(name)
        ? []
        : sourceFiles(full);
    return CODE.test(name) ? [full] : [];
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
  const files = sourceFiles(root);

  it("has source files to check, tests and demo files among them", () => {
    expect(files.length).toBeGreaterThan(15);
    const names = files.map((file) => path.relative(root, file));
    expect(names).toContain("test/imports.test.ts");
    expect(names).toContain("demo/mock.js");
    expect(names).toContain("build.mjs");
    expect(names).toContain("vitest.config.ts");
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
        // The app itself ships only `dependencies`; tests, demo and build may use the dev ones.
        const inApp = path.relative(root, file).startsWith(`src${path.sep}`);
        const isTest = /\.test\./.test(file);
        const ok =
          allowedPackages.has(name) ||
          (devPackages.has(name) && (!inApp || isTest));
        if (!ok) offences.push(`${path.relative(root, file)}: ${specifier}`);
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

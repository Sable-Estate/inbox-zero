import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";

const WEB_ROOT = path.resolve(import.meta.dirname, "../..");
const PACKAGES_ROOT = path.resolve(WEB_ROOT, "../../packages");
const WORKER_ENTRY = path.join(import.meta.dirname, "engine-worker.ts");

const FORBIDDEN_SPECIFIERS = new Set([
  "@/env",
  "next/headers",
  "server-only",
  "@/utils/prisma",
]);
const FORBIDDEN_FILES = new Set([
  path.join(WEB_ROOT, "env.ts"),
  path.join(WEB_ROOT, "utils/prisma.ts"),
]);

describe("mail engine worker import tree", () => {
  it("never reaches server-only modules", () => {
    const chain = findForbiddenChain(WORKER_ENTRY);
    if (chain) {
      throw new Error(
        `The mail worker reaches a server-only module:\n  ${chain.join("\n  -> ")}`,
      );
    }
  });

  it("names the chain of files when a forbidden module is reached", () => {
    const fixtureRoot = fs.mkdtempSync(path.join(os.tmpdir(), "worker-chain-"));
    try {
      fs.writeFileSync(
        path.join(fixtureRoot, "entry.ts"),
        'import { a } from "./a";\nexport const x = a;\n',
      );
      fs.writeFileSync(
        path.join(fixtureRoot, "a.ts"),
        'import type { T } from "next/headers";\nimport { b } from "./b";\nexport const a = b;\n',
      );
      fs.writeFileSync(
        path.join(fixtureRoot, "b.ts"),
        'import { env } from "@/env";\nexport const b = env;\n',
      );
      const chain = findForbiddenChain(path.join(fixtureRoot, "entry.ts"));
      expect(chain?.map((file) => file.split("/").pop())).toEqual([
        "entry.ts",
        "a.ts",
        "b.ts",
        "env",
      ]);
    } finally {
      fs.rmSync(fixtureRoot, { recursive: true, force: true });
    }
  });

  it("fails, and does not skip, a relative import that cannot be found", () => {
    const fixtureRoot = fs.mkdtempSync(path.join(os.tmpdir(), "worker-chain-"));
    try {
      fs.writeFileSync(
        path.join(fixtureRoot, "entry.ts"),
        'import { gone } from "./not-there";\nexport const x = gone;\n',
      );
      expect(() =>
        findForbiddenChain(path.join(fixtureRoot, "entry.ts")),
      ).toThrow(/"\.\/not-there".*cannot be found/);
    } finally {
      fs.rmSync(fixtureRoot, { recursive: true, force: true });
    }
  });
});

function findForbiddenChain(entry: string): string[] | null {
  const seen = new Set<string>();

  const visit = (file: string, chain: string[]): string[] | null => {
    if (seen.has(file)) return null;
    seen.add(file);

    for (const specifier of readRuntimeImports(file)) {
      if (FORBIDDEN_SPECIFIERS.has(specifier)) {
        return [...chain, file, specifier].map(displayPath);
      }
      const resolved = resolveSpecifier(specifier, file);
      if (resolved === undefined) {
        throw new Error(
          `${displayPath(file)} imports "${specifier}", which cannot be found`,
        );
      }
      if (!resolved) continue;
      if (FORBIDDEN_FILES.has(resolved)) {
        return [...chain, file, resolved].map(displayPath);
      }
      const found = visit(resolved, [...chain, file]);
      if (found) return found;
    }
    return null;
  };

  return visit(entry, []);
}

function displayPath(value: string) {
  return path.isAbsolute(value) ? path.relative(WEB_ROOT, value) : value;
}

function readRuntimeImports(file: string): string[] {
  const source = ts.createSourceFile(
    file,
    fs.readFileSync(file, "utf8"),
    ts.ScriptTarget.Latest,
    true,
    file.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
  );
  const specifiers: string[] = [];

  for (const statement of source.statements) {
    if (ts.isImportDeclaration(statement)) {
      const clause = statement.importClause;
      if (clause?.isTypeOnly) continue;
      const named = clause?.namedBindings;
      const onlyInlineTypes =
        clause &&
        !clause.name &&
        named &&
        ts.isNamedImports(named) &&
        named.elements.length > 0 &&
        named.elements.every((element) => element.isTypeOnly);
      if (onlyInlineTypes) continue;
      if (ts.isStringLiteral(statement.moduleSpecifier)) {
        specifiers.push(statement.moduleSpecifier.text);
      }
    } else if (
      ts.isExportDeclaration(statement) &&
      statement.moduleSpecifier &&
      !statement.isTypeOnly &&
      ts.isStringLiteral(statement.moduleSpecifier)
    ) {
      specifiers.push(statement.moduleSpecifier.text);
    }
  }
  return specifiers;
}

// A file: the path. null: not code to follow. undefined: it is not there.
function resolveSpecifier(
  specifier: string,
  fromFile: string,
): string | null | undefined {
  if (specifier.startsWith("@/")) {
    return resolveFile(path.join(WEB_ROOT, specifier.slice(2)));
  }
  if (specifier.startsWith(".")) {
    return resolveFile(path.resolve(path.dirname(fromFile), specifier));
  }
  return resolveWorkspacePackage(specifier);
}

function resolveWorkspacePackage(specifier: string): string | null {
  for (const dir of fs.readdirSync(PACKAGES_ROOT)) {
    const manifestPath = path.join(PACKAGES_ROOT, dir, "package.json");
    if (!fs.existsSync(manifestPath)) continue;
    const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
    if (
      specifier !== manifest.name &&
      !specifier.startsWith(`${manifest.name}/`)
    ) {
      continue;
    }
    const subpath = `.${specifier.slice(manifest.name.length)}`;
    const target = pickExportTarget(manifest.exports?.[subpath]);
    if (!target) {
      throw new Error(`No export for ${specifier} in ${manifest.name}`);
    }
    return resolveFile(path.join(PACKAGES_ROOT, dir, target)) ?? null;
  }
  return null;
}

function pickExportTarget(entry: unknown): string | null {
  if (typeof entry === "string") return entry;
  if (entry && typeof entry === "object") {
    const conditions = entry as Record<string, unknown>;
    return pickExportTarget(
      conditions.import ?? conditions.default ?? conditions.types,
    );
  }
  return null;
}

function resolveFile(base: string): string | null | undefined {
  const candidates = [
    base,
    `${base}.ts`,
    `${base}.tsx`,
    path.join(base, "index.ts"),
    path.join(base, "index.tsx"),
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
      return /\.(ts|tsx)$/.test(candidate) ? candidate : null;
    }
  }
  return;
}

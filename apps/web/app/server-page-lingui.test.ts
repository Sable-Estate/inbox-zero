import fs from "node:fs";
import path from "node:path";
import ts from "typescript";
import { describe, it } from "vitest";

const APP_DIR = import.meta.dirname;
const ROUTE_FILES = new Set(["page.tsx", "layout.tsx", "not-found.tsx"]);
const LINGUI_NAMES = new Set(["Trans", "t", "useLingui"]);

// File (relative to app/) -> why it may use Lingui without calling initLingui.
const EXCEPTIONS: Record<string, string> = {};

describe("server routes that use Lingui", () => {
  it("each page, layout and not-found calls initLingui itself", () => {
    const missing = findRouteFiles(APP_DIR)
      .map((file) => ({ file, relative: path.relative(APP_DIR, file) }))
      .filter(({ relative }) => !(relative in EXCEPTIONS))
      .filter(({ file }) => {
        const source = parse(file);
        return (
          !isClientComponent(source) &&
          usesLingui(source) &&
          !callsInitLingui(source)
        );
      })
      .map(({ relative }) => relative);

    if (missing.length > 0) {
      throw new Error(
        `These server routes use Lingui without \`await initLingui()\`:\n  ${missing.join("\n  ")}`,
      );
    }
  });
});

function findRouteFiles(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return findRouteFiles(full);
    return ROUTE_FILES.has(entry.name) ? [full] : [];
  });
}

function parse(file: string) {
  return ts.createSourceFile(
    file,
    fs.readFileSync(file, "utf8"),
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TSX,
  );
}

function isClientComponent(source: ts.SourceFile) {
  for (const statement of source.statements) {
    if (!ts.isExpressionStatement(statement)) return false;
    if (
      ts.isStringLiteral(statement.expression) &&
      statement.expression.text === "use client"
    ) {
      return true;
    }
  }
  return false;
}

function usesLingui(source: ts.SourceFile) {
  return source.statements.some((statement) => {
    if (!ts.isImportDeclaration(statement)) return false;
    if (!ts.isStringLiteral(statement.moduleSpecifier)) return false;
    if (!statement.moduleSpecifier.text.startsWith("@lingui/")) return false;
    const named = statement.importClause?.namedBindings;
    return (
      !!named &&
      ts.isNamedImports(named) &&
      named.elements.some((element) =>
        LINGUI_NAMES.has((element.propertyName ?? element.name).text),
      )
    );
  });
}

function callsInitLingui(source: ts.SourceFile) {
  let found = false;
  const visit = (node: ts.Node) => {
    if (
      ts.isCallExpression(node) &&
      ts.isIdentifier(node.expression) &&
      node.expression.text === "initLingui"
    ) {
      found = true;
    }
    if (!found) ts.forEachChild(node, visit);
  };
  visit(source);
  return found;
}

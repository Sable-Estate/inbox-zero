import fs from "node:fs";
import path from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";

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

  it("counts the call only inside the page's own function", () => {
    const withCall =
      "export default async function Page() { await initLingui(); return null; }";
    expect(callsInitLingui(source(withCall))).toBe(true);
    expect(
      callsInitLingui(
        source(
          "export default async function Page() { await initLingui(); }\nexport async function generateMetadata() { await initLingui(); }",
        ),
      ),
    ).toBe(true);
    expect(
      callsInitLingui(
        source(
          "export default function Page() { return null; }\nexport async function generateMetadata() { await initLingui(); }",
        ),
      ),
    ).toBe(false);
    expect(
      callsInitLingui(
        source("export default function Page() { initLingui(); return null; }"),
      ),
    ).toBe(false);
    expect(
      callsInitLingui(
        source(
          "export default async function Page() { const later = async () => { await initLingui(); }; return later; }",
        ),
      ),
    ).toBe(false);
    expect(
      callsInitLingui(
        source(
          "const Page = async () => { await initLingui(); return null; };\nexport default Page;",
        ),
      ),
    ).toBe(true);
  });
});

function source(code: string) {
  return ts.createSourceFile(
    "page.tsx",
    code,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TSX,
  );
}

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

// `await initLingui()` has to stand in the body of the default export itself,
// not in a helper, a nested callback or generateMetadata.
function callsInitLingui(source: ts.SourceFile) {
  const page = defaultExportFunction(source);
  if (!page?.body) return false;
  let found = false;
  const visit = (node: ts.Node) => {
    if (
      ts.isAwaitExpression(node) &&
      ts.isCallExpression(node.expression) &&
      ts.isIdentifier(node.expression.expression) &&
      node.expression.expression.text === "initLingui"
    ) {
      found = true;
    }
    if (!found && !ts.isFunctionLike(node)) ts.forEachChild(node, visit);
  };
  ts.forEachChild(page.body, visit);
  return found;
}

function defaultExportFunction(source: ts.SourceFile) {
  const isDefault = (node: ts.Node) =>
    ts.canHaveModifiers(node) &&
    ts.getModifiers(node)?.some((m) => m.kind === ts.SyntaxKind.DefaultKeyword);
  const asFunction = (node: ts.Node | undefined) =>
    node && (ts.isFunctionLike(node) && "body" in node ? node : undefined);
  for (const statement of source.statements) {
    if (ts.isFunctionDeclaration(statement) && isDefault(statement))
      return statement;
    if (ts.isExportAssignment(statement) && !statement.isExportEquals) {
      const expression = statement.expression;
      if (!ts.isIdentifier(expression)) return asFunction(expression);
      for (const other of source.statements) {
        if (
          ts.isFunctionDeclaration(other) &&
          other.name?.text === expression.text
        )
          return other;
        if (ts.isVariableStatement(other))
          for (const declaration of other.declarationList.declarations)
            if (
              ts.isIdentifier(declaration.name) &&
              declaration.name.text === expression.text
            )
              return asFunction(declaration.initializer);
      }
    }
  }
  return;
}

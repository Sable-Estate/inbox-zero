import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";

const WEB_ROOT = path.resolve(__dirname, "../..");
const SAFE_ACTION_MODULE = "@/utils/actions/safe-action";
const CLIENTS = ["actionClient", "actionClientUser", "adminActionClient"];
const IGNORED_DIRECTORIES = new Set([
  ".next",
  ".turbo",
  "build",
  "coverage",
  "dist",
  "generated",
  "node_modules",
  "out",
]);

/** Actions on `adminActionClient`: platform administrators only. */
const ADMIN_ACTIONS = [
  "utils/actions/admin.ts#adminBackfillPremiumAdminsAction",
  "utils/actions/admin.ts#adminCleanupDraftsAction",
  "utils/actions/admin.ts#adminConvertGmailUrlAction",
  "utils/actions/admin.ts#adminDeleteAccountAction",
  "utils/actions/admin.ts#adminDisableAllRulesAction",
  "utils/actions/admin.ts#adminGetLabelsAction",
  "utils/actions/admin.ts#adminGetUserInfoAction",
  "utils/actions/admin.ts#adminHashEmailAction",
  "utils/actions/admin.ts#adminLoadResponseTimeDataAction",
  "utils/actions/admin.ts#adminProcessHistoryAction",
  "utils/actions/admin.ts#adminSyncAllStripeCustomersToDbAction",
  "utils/actions/admin.ts#adminSyncAppleSubscriptionForUserAction",
  "utils/actions/admin.ts#adminSyncStripeForAllUsersAction",
  "utils/actions/admin.ts#adminSyncStripeForUserAction",
  "utils/actions/admin.ts#adminWatchEmailsAction",
  "utils/actions/permissions.ts#adminCheckPermissionsAction",
  "utils/actions/premium.ts#adminChangePremiumStatusAction",
  "utils/actions/scim.ts#createScimConnectionAction",
  "utils/actions/scim.ts#revokeScimCredentialAction",
  "utils/actions/sso.ts#registerSSOProviderAction",
];

/** Exports that aren't built on an action client, with the reason. */
const OTHER_EXPORTS: Record<string, string> = {
  "app/(landing)/components/test-action.ts#testAction":
    "reads nothing and changes nothing; waits and answers a fixed text",
};

type ActionExport = {
  key: string;
  /** The safe-action client the export is built on, or null. */
  client: string | null;
};

const files = findUseServerFiles();
const actions = files.flatMap(readActionExports);

describe("server actions", () => {
  it("finds the server action files", () => {
    expect(files.length).toBeGreaterThan(50);
    expect(actions.length).toBeGreaterThan(200);
  });

  it("has no \"use server\" inside a function", () => {
    expect(findInlineUseServer()).toEqual([]);
  });

  it.each(actions.map((action) => [action.key, action] as const))(
    "%s is built on a known client or listed",
    (key, action) => {
      if (OTHER_EXPORTS[key]) {
        expect(action.client).toBeNull();
        return;
      }
      expect(action.client, `${key} is not built on a known client`).not.toBe(
        null,
      );
      expect(CLIENTS).toContain(action.client);
    },
  );

  it("lists exactly the actions on adminActionClient", () => {
    const found = actions
      .filter((action) => action.client === "adminActionClient")
      .map((action) => action.key);
    expect(found.sort()).toEqual([...ADMIN_ACTIONS].sort());
  });

  it("names no export that no longer exists", () => {
    const keys = new Set(actions.map((action) => action.key));
    for (const key of [...ADMIN_ACTIONS, ...Object.keys(OTHER_EXPORTS)])
      expect(keys, `${key} no longer exists`).toContain(key);
  });
});

function findUseServerFiles() {
  return sourceFiles().filter((file) => {
    const source = readFileSync(path.join(WEB_ROOT, file), "utf8");
    if (!source.includes("use server")) return false;
    return hasUseServerDirective(parse(file, source).statements);
  });
}

function readActionExports(file: string): ActionExport[] {
  const sf = parse(file);
  const imports = new Map<string, { module: string; name: string }>();
  const locals = new Map<string, ts.Expression>();
  const found: ActionExport[] = [];
  const key = (name: string) => `${file}#${name}`;

  for (const statement of sf.statements) {
    if (ts.isImportDeclaration(statement)) {
      const clause = statement.importClause;
      if (!clause || clause.isTypeOnly) continue;
      const module = (statement.moduleSpecifier as ts.StringLiteral).text;
      const bindings = clause.namedBindings;
      if (bindings && ts.isNamedImports(bindings)) {
        for (const element of bindings.elements)
          imports.set(element.name.text, {
            module,
            name: (element.propertyName ?? element.name).text,
          });
      }
      continue;
    }
    if (ts.isVariableStatement(statement)) {
      for (const decl of statement.declarationList.declarations)
        if (ts.isIdentifier(decl.name) && decl.initializer)
          locals.set(decl.name.text, decl.initializer);
    }
  }

  const resolveClient = (
    expression: ts.Expression,
    seen: Set<string>,
  ): string | null => {
    let current = expression;
    while (true) {
      if (ts.isCallExpression(current)) {
        const callee = current.expression;
        if (!ts.isPropertyAccessExpression(callee)) return null;
        current = callee.expression;
        continue;
      }
      if (ts.isParenthesizedExpression(current)) {
        current = current.expression;
        continue;
      }
      break;
    }
    if (!ts.isIdentifier(current)) return null;
    const imported = imports.get(current.text);
    if (imported)
      return imported.module === SAFE_ACTION_MODULE &&
        CLIENTS.includes(imported.name)
        ? imported.name
        : null;
    const local = locals.get(current.text);
    if (!local || seen.has(current.text)) return null;
    seen.add(current.text);
    return resolveClient(local, seen);
  };

  const isAction = (expression: ts.Expression) =>
    ts.isCallExpression(expression) &&
    ts.isPropertyAccessExpression(expression.expression) &&
    expression.expression.name.text === "action";

  for (const statement of sf.statements) {
    const exported =
      ts.canHaveModifiers(statement) &&
      (ts.getModifiers(statement) ?? []).some(
        (modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword,
      );

    if (ts.isVariableStatement(statement) && exported) {
      for (const decl of statement.declarationList.declarations) {
        const name = ts.isIdentifier(decl.name) ? decl.name.text : "(pattern)";
        const init = decl.initializer;
        found.push({
          key: key(name),
          client:
            init && isAction(init) ? resolveClient(init, new Set()) : null,
        });
      }
    } else if (
      (ts.isFunctionDeclaration(statement) ||
        ts.isClassDeclaration(statement)) &&
      exported
    ) {
      found.push({ key: key(statement.name?.text ?? "default"), client: null });
    } else if (ts.isExportDeclaration(statement) && !statement.isTypeOnly) {
      const clause = statement.exportClause;
      if (!clause || !ts.isNamedExports(clause)) {
        found.push({ key: key("export *"), client: null });
        continue;
      }
      for (const element of clause.elements) {
        if (element.isTypeOnly) continue;
        const local = locals.get((element.propertyName ?? element.name).text);
        found.push({
          key: key(element.name.text),
          client:
            !statement.moduleSpecifier && local && isAction(local)
              ? resolveClient(local, new Set())
              : null,
        });
      }
    } else if (ts.isExportAssignment(statement)) {
      found.push({ key: key("default"), client: null });
    }
  }

  return found;
}

function findInlineUseServer() {
  const found: string[] = [];
  for (const file of sourceFiles()) {
    const source = readFileSync(path.join(WEB_ROOT, file), "utf8");
    if (!source.includes("use server")) continue;
    const sf = parse(file, source);
    const visit = (node: ts.Node) => {
      if (ts.isBlock(node) && hasUseServerDirective(node.statements))
        found.push(file);
      ts.forEachChild(node, visit);
    };
    visit(sf);
  }
  return found;
}

function hasUseServerDirective(statements: ts.NodeArray<ts.Statement>) {
  for (const statement of statements) {
    if (
      !ts.isExpressionStatement(statement) ||
      !ts.isStringLiteral(statement.expression)
    )
      return false;
    if (statement.expression.text === "use server") return true;
  }
  return false;
}

function parse(file: string, source?: string) {
  return ts.createSourceFile(
    file,
    source ?? readFileSync(path.join(WEB_ROOT, file), "utf8"),
    ts.ScriptTarget.Latest,
    true,
    file.endsWith("x") ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
  );
}

function sourceFiles() {
  const out: string[] = [];
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir)) {
      if (IGNORED_DIRECTORIES.has(entry) || entry.startsWith(".")) continue;
      const full = path.join(dir, entry);
      if (statSync(full).isDirectory()) walk(full);
      else if (/\.tsx?$/.test(entry) && !/\.test\.tsx?$/.test(entry))
        out.push(path.relative(WEB_ROOT, full).split(path.sep).join("/"));
    }
  };
  walk(WEB_ROOT);
  return out.sort();
}

import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import ts from "typescript";

export const WEB_ROOT = path.resolve(import.meta.dirname, "..");

export const HTTP_METHODS = [
  "GET",
  "HEAD",
  "POST",
  "PUT",
  "PATCH",
  "DELETE",
  "OPTIONS",
] as const;

export type Binding = { module: string; name: string };

/** Wrappers that make the caller sign in, each from its own module. */
export const SIGNED_IN_WRAPPERS: Record<string, string> = {
  withAuth: "@/utils/middleware",
  withEmailAccount: "@/utils/middleware",
  withEmailProvider: "@/utils/middleware",
  withAccountApiKey: "@/utils/api-middleware",
  withStatsApiKey: "@/utils/api-middleware",
  withMailSplits: "@/utils/mail-api/splits",
  createOrgStatsRoute: "@/app/api/organizations/[organizationId]/stats/utils",
};

export const ADMIN_WRAPPER: Binding = {
  module: "@/utils/middleware",
  name: "withAdmin",
};

export const ORG_ADMIN_CHECK: Binding = {
  module: "@/utils/organizations/access",
  name: "fetchAndCheckIsAdmin",
};

/** Checks that the caller belongs to the organisation in the path. */
export const ORG_MEMBER_CHECKS: Record<string, Binding> = {
  fetchAndCheckIsMember: {
    module: "@/utils/organizations/access",
    name: "fetchAndCheckIsMember",
  },
  getTeamAccess: {
    module: "@/utils/organizations/team-access",
    name: "getTeamAccess",
  },
};

/** Checks of a secret the app shares with its own cron, queue or workers. */
export const SECRET_CHECKS: Record<string, Binding> = {
  hasCronSecret: { module: "@/utils/cron", name: "hasCronSecret" },
  hasPostCronSecret: { module: "@/utils/cron", name: "hasPostCronSecret" },
  isAuthorizedCronOrInternalRequest: {
    module: "@/utils/cron",
    name: "isAuthorizedCronOrInternalRequest",
  },
  withQstashOrInternal: {
    module: "@/utils/qstash",
    name: "withQstashOrInternal",
  },
  isValidInternalApiKey: {
    module: "@/utils/internal-api",
    name: "isValidInternalApiKey",
  },
  HEALTH_API_KEY: { module: "@/env", name: "env.HEALTH_API_KEY" },
};

/** The check that a queue route runs only on the host whose queue delivers to it. */
export const QUEUE_HOST_WRAPPER: Binding = {
  module: "@/utils/queue/vercel-queue-route",
  name: "withVercelQueueHost",
};

/** Delivery checks of a queue library, and the host check around them. */
export const QUEUE_CHECKS: Record<string, Binding> = {
  withVercelQueueHost: QUEUE_HOST_WRAPPER,
  handleCallback: { module: "@vercel/queue", name: "handleCallback" },
  createForwardingQueueHandler: {
    module: "@/utils/queue/create-forwarding-queue-handler",
    name: "createForwardingQueueHandler",
  },
};

/** Checks of a signature or token that an outside provider sends. */
export const SIGNATURE_CHECKS: Record<string, Binding> = {
  stripeWebhookSecret: { module: "@/env", name: "env.STRIPE_WEBHOOK_SECRET" },
  lemonSqueezySigningSecret: {
    module: "@/env",
    name: "env.LEMON_SQUEEZY_SIGNING_SECRET",
  },
  verifyAppleNotificationPayload: {
    module: "@/ee/billing/apple",
    name: "verifyAppleNotificationPayload",
  },
  googlePubSubToken: {
    module: "@/env",
    name: "env.GOOGLE_PUBSUB_VERIFICATION_TOKEN",
  },
  outlookClientState: {
    module: "@/env",
    name: "env.MICROSOFT_WEBHOOK_CLIENT_STATE",
  },
  validateSlackWebhookRequest: {
    module: "@/utils/messaging/providers/slack/verify-signature",
    name: "validateSlackWebhookRequest",
  },
  handleChatReadSlackEvent: {
    module: "@/utils/messaging/chat-read/webhooks",
    name: "handleChatReadSlackEvent",
  },
  handleTeamsChatNotification: {
    module: "@/utils/messaging/chat-read/webhooks",
    name: "handleTeamsChatNotification",
  },
  handleMessagingWebhookRoute: {
    module: "@/utils/messaging/chat-sdk/webhook-route",
    name: "handleMessagingWebhookRoute",
  },
  verifyStandardWebhook: {
    module: "@/utils/webhooks/verify-standard-webhook",
    name: "verifyStandardWebhook",
  },
  handleImageProxyRequest: {
    module: "@inboxzero/image-proxy/proxy-service",
    name: "handleImageProxyRequest",
  },
  verifyOutlookAddInToken: {
    module: "@/utils/mail-add-ins/outlook-token",
    name: "verifyOutlookAddInToken",
  },
  verifyRavenAssertion: {
    module: "@/utils/raven/sso-assertion",
    name: "verifyRavenAssertion",
  },
  authorizeWopi: {
    module: "@/utils/collabora/wopi-access",
    name: "authorizeWopi",
  },
};

export type MethodForm =
  | "wrapper call"
  | "function"
  | "alias"
  | "destructured"
  | "arrow"
  | "other call";

export type RouteMethod = {
  /** Path of the route file relative to apps/web, e.g. app/api/search/route.ts */
  file: string;
  method: string;
  form: MethodForm;
  /** The outermost call that builds the method, if any. */
  wrapper: Binding | null;
  /** Names of `true` options passed to the wrapper as an object literal. */
  wrapperFlags: string[];
  /** Every imported binding the method reaches inside its own file. */
  uses: Binding[];
  /** The imported bindings the method calls inside its own file. */
  calls: Binding[];
};

export type RouteScan = { methods: RouteMethod[]; problems: string[] };

let cached: RouteScan | undefined;

export function scanRoutes(): RouteScan {
  cached ??= scanFiles(findRouteFiles());
  return cached;
}

export function findRouteFiles(): string[] {
  const files: string[] = [];
  walk(path.join(WEB_ROOT, "app"), files);
  return files.sort();
}

export function scanFiles(files: string[]): RouteScan {
  const methods: RouteMethod[] = [];
  const problems: string[] = [];
  for (const file of files) {
    const result = scanRouteFile(file);
    methods.push(...result.methods);
    problems.push(...result.problems);
  }
  return { methods, problems };
}

export function scanRouteFile(file: string): RouteScan {
  const source = readFileSync(path.join(WEB_ROOT, file), "utf8");
  return scanSource(file, source);
}

export function scanSource(file: string, source: string): RouteScan {
  const sf = ts.createSourceFile(
    file,
    source,
    ts.ScriptTarget.Latest,
    true,
    file.endsWith("x") ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
  );
  const imports = new Map<string, Binding>();
  const locals = new Map<string, ts.Node>();
  const methods: RouteMethod[] = [];
  const problems: string[] = [];
  const exported: { name: string; form: MethodForm; node: ts.Node }[] = [];
  const reexports: { local: string; exported: string }[] = [];

  for (const statement of sf.statements) {
    if (ts.isImportDeclaration(statement)) {
      readImport(file, statement, imports);
      continue;
    }

    const isExported = hasExportModifier(statement);

    if (ts.isFunctionDeclaration(statement) && statement.name) {
      locals.set(statement.name.text, statement);
      if (isExported)
        exported.push({
          name: statement.name.text,
          form: "function",
          node: statement,
        });
      continue;
    }

    if (ts.isClassDeclaration(statement) && statement.name) {
      locals.set(statement.name.text, statement);
      continue;
    }

    if (ts.isVariableStatement(statement)) {
      for (const decl of statement.declarationList.declarations) {
        if (ts.isIdentifier(decl.name)) {
          if (decl.initializer) locals.set(decl.name.text, decl.initializer);
          if (isExported && decl.initializer)
            exported.push({
              name: decl.name.text,
              form: formOf(decl.initializer),
              node: decl.initializer,
            });
          else if (isExported && isHttpMethod(decl.name.text))
            problems.push(`${file}: ${decl.name.text} has no value`);
          continue;
        }
        if (ts.isObjectBindingPattern(decl.name) && decl.initializer) {
          for (const element of decl.name.elements) {
            if (!ts.isIdentifier(element.name)) {
              problems.push(`${file}: nested destructuring is not read`);
              continue;
            }
            locals.set(element.name.text, decl.initializer);
            if (isExported)
              exported.push({
                name: element.name.text,
                form: "destructured",
                node: decl.initializer,
              });
          }
          continue;
        }
        if (isExported)
          problems.push(`${file}: an exported declaration is not read`);
      }
      continue;
    }

    if (ts.isExportDeclaration(statement)) {
      if (statement.isTypeOnly) continue;
      if (statement.moduleSpecifier || !statement.exportClause) {
        problems.push(`${file}: re-exports from another module are not read`);
        continue;
      }
      if (ts.isNamedExports(statement.exportClause)) {
        for (const element of statement.exportClause.elements) {
          reexports.push({
            local: (element.propertyName ?? element.name).text,
            exported: element.name.text,
          });
        }
      } else {
        problems.push(`${file}: namespace exports are not read`);
      }
      continue;
    }

    if (ts.isExportAssignment(statement)) {
      problems.push(`${file}: a default export is not read`);
      continue;
    }

    if (isExported && !ts.isInterfaceDeclaration(statement)) {
      if (
        !ts.isTypeAliasDeclaration(statement) &&
        !ts.isEnumDeclaration(statement)
      )
        problems.push(`${file}: an exported statement is not read`);
    }
  }

  for (const { local, exported: name } of reexports) {
    const node = locals.get(local);
    if (!node) {
      if (isHttpMethod(name))
        problems.push(`${file}: ${name} names an unknown local ${local}`);
      continue;
    }
    exported.push({
      name,
      form: "alias",
      node: ts.factory.createIdentifier(local),
    });
  }

  for (const entry of exported) {
    if (!isHttpMethod(entry.name)) continue;

    const { wrapper, wrapperFlags } = readWrapper(entry.node, imports, locals);
    const { uses, calls } = collectUses(entry.node, imports, locals);
    let form = entry.form;
    if (form === "wrapper call" && !wrapper) form = "other call";

    if (form === "alias" && !locals.has(identifierText(entry.node) ?? "")) {
      problems.push(
        `${file}: ${entry.name} aliases something the test can't read`,
      );
      continue;
    }

    methods.push({
      file,
      method: entry.name,
      form,
      wrapper,
      wrapperFlags,
      uses,
      calls,
    });
  }

  return { methods, problems };
}

/**
 * Whether the method applies a check: a function check must be called, a
 * setting (`env.X`) must be read.
 */
export function usesBinding(method: RouteMethod, binding: Binding) {
  const pool = binding.name.startsWith("env.") ? method.uses : method.calls;
  return pool.some(
    (use) => use.module === binding.module && use.name === binding.name,
  );
}

/** Imported bindings a named top-level function of a module calls. */
export function functionCalls(file: string, functionName: string): Binding[] {
  const source = readFileSync(path.join(WEB_ROOT, file), "utf8");
  const sf = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
  const imports = new Map<string, Binding>();
  const locals = new Map<string, ts.Node>();
  for (const statement of sf.statements) {
    if (ts.isImportDeclaration(statement)) readImport(file, statement, imports);
    else if (ts.isFunctionDeclaration(statement) && statement.name)
      locals.set(statement.name.text, statement);
    else if (ts.isVariableStatement(statement))
      for (const decl of statement.declarationList.declarations)
        if (ts.isIdentifier(decl.name) && decl.initializer)
          locals.set(decl.name.text, decl.initializer);
  }
  const target = locals.get(functionName);
  if (!target) return [];
  return collectUses(target, imports, locals).calls;
}

export function isSignedInWrapper(binding: Binding | null) {
  if (!binding) return false;
  return SIGNED_IN_WRAPPERS[binding.name] === binding.module;
}

export function sameBinding(a: Binding | null, b: Binding) {
  return !!a && a.module === b.module && a.name === b.name;
}

/** Methods that reach any of the given checks, for the refusal tests. */
export function methodsUsing(checks: Record<string, Binding>) {
  const wanted = Object.values(checks);
  return scanRoutes().methods.filter((method) =>
    wanted.some((binding) => usesBinding(method, binding)),
  );
}

export function methodKey(method: { file: string; method: string }) {
  return `${method.method} ${method.file}`;
}

function walk(dir: string, files: string[]) {
  for (const entry of readdirSync(dir)) {
    if (entry === "node_modules") continue;
    const full = path.join(dir, entry);
    if (statSync(full).isDirectory()) {
      walk(full, files);
    } else if (entry === "route.ts" || entry === "route.tsx") {
      files.push(path.relative(WEB_ROOT, full).split(path.sep).join("/"));
    }
  }
}

function readImport(
  file: string,
  statement: ts.ImportDeclaration,
  imports: Map<string, Binding>,
) {
  if (!ts.isStringLiteral(statement.moduleSpecifier)) return;
  const clause = statement.importClause;
  if (!clause || clause.isTypeOnly) return;
  const module = normaliseModule(file, statement.moduleSpecifier.text);

  if (clause.name) imports.set(clause.name.text, { module, name: "default" });

  const bindings = clause.namedBindings;
  if (!bindings) return;
  if (ts.isNamespaceImport(bindings)) {
    imports.set(bindings.name.text, { module, name: "*" });
    return;
  }
  for (const element of bindings.elements) {
    if (element.isTypeOnly) continue;
    imports.set(element.name.text, {
      module,
      name: (element.propertyName ?? element.name).text,
    });
  }
}

function normaliseModule(file: string, specifier: string) {
  if (!specifier.startsWith(".")) return specifier;
  const resolved = path.posix.join(path.posix.dirname(file), specifier);
  return `@/${resolved.replace(/\.(tsx?|jsx?)$/, "")}`;
}

function formOf(node: ts.Expression): MethodForm {
  const inner = unwrap(node);
  if (ts.isCallExpression(inner)) return "wrapper call";
  if (ts.isArrowFunction(inner) || ts.isFunctionExpression(inner))
    return "arrow";
  if (ts.isIdentifier(inner)) return "alias";
  return "other call";
}

function readWrapper(
  node: ts.Node,
  imports: Map<string, Binding>,
  locals: Map<string, ts.Node>,
): { wrapper: Binding | null; wrapperFlags: string[] } {
  const seen = new Set<string>();
  let current: ts.Node = unwrap(node);
  // Follow `export const HEAD = GET` and similar local aliases.
  while (ts.isIdentifier(current) && locals.has(current.text)) {
    if (seen.has(current.text)) break;
    seen.add(current.text);
    current = unwrap(locals.get(current.text)!);
  }
  if (!ts.isCallExpression(current)) return { wrapper: null, wrapperFlags: [] };

  const callee = unwrap(current.expression);
  if (!ts.isIdentifier(callee)) return { wrapper: null, wrapperFlags: [] };
  const wrapper = imports.get(callee.text) ?? null;

  const wrapperFlags: string[] = [];
  for (const arg of current.arguments) {
    if (!ts.isObjectLiteralExpression(arg)) continue;
    for (const property of arg.properties) {
      if (
        ts.isPropertyAssignment(property) &&
        property.initializer.kind === ts.SyntaxKind.TrueKeyword &&
        (ts.isIdentifier(property.name) || ts.isStringLiteral(property.name))
      ) {
        wrapperFlags.push(property.name.text);
      } else if (
        (ts.isPropertyAssignment(property) ||
          ts.isShorthandPropertyAssignment(property)) &&
        (ts.isIdentifier(property.name) || ts.isStringLiteral(property.name))
      ) {
        // A flag whose value the test can't see is recorded, so it can't
        // slip past a by-name list.
        if (
          !ts.isPropertyAssignment(property) ||
          property.initializer.kind !== ts.SyntaxKind.FalseKeyword
        )
          wrapperFlags.push(`${property.name.text}?`);
      } else if (ts.isSpreadAssignment(property)) {
        wrapperFlags.push("...?");
      }
    }
  }
  return { wrapper, wrapperFlags };
}

function collectUses(
  node: ts.Node,
  imports: Map<string, Binding>,
  locals: Map<string, ts.Node>,
): { uses: Binding[]; calls: Binding[] } {
  const found = new Map<string, Binding>();
  const called = new Map<string, Binding>();
  const visitedLocals = new Set<string>();

  const add = (binding: Binding) =>
    found.set(`${binding.module}#${binding.name}`, binding);

  const visit = (current: ts.Node) => {
    if (ts.isCallExpression(current)) {
      const callee = unwrap(current.expression);
      if (ts.isIdentifier(callee) && imports.has(callee.text)) {
        const binding = imports.get(callee.text)!;
        called.set(`${binding.module}#${binding.name}`, binding);
      }
    }
    if (ts.isPropertyAccessExpression(current)) {
      const root = unwrap(current.expression);
      if (ts.isIdentifier(root) && imports.has(root.text)) {
        const binding = imports.get(root.text)!;
        add({
          module: binding.module,
          name: `${root.text}.${current.name.text}`,
        });
      }
    }
    if (ts.isIdentifier(current) && !isPropertyName(current)) {
      const name = current.text;
      const imported = imports.get(name);
      if (imported) add(imported);
      const local = locals.get(name);
      if (local && !visitedLocals.has(name)) {
        visitedLocals.add(name);
        visit(local);
      }
    }
    ts.forEachChild(current, visit);
  };

  visit(node);
  return { uses: [...found.values()], calls: [...called.values()] };
}

function isPropertyName(node: ts.Identifier) {
  const parent = node.parent;
  if (!parent) return false;
  if (ts.isPropertyAccessExpression(parent) && parent.name === node)
    return true;
  if (ts.isPropertyAssignment(parent) && parent.name === node) return true;
  return false;
}

function unwrap(node: ts.Node): ts.Node {
  let current = node;
  while (
    ts.isParenthesizedExpression(current) ||
    ts.isAsExpression(current) ||
    ts.isSatisfiesExpression(current) ||
    ts.isNonNullExpression(current) ||
    ts.isTypeAssertionExpression(current)
  ) {
    current = current.expression;
  }
  return current;
}

function identifierText(node: ts.Node) {
  return ts.isIdentifier(node) ? node.text : undefined;
}

function hasExportModifier(statement: ts.Statement) {
  return (
    ts.canHaveModifiers(statement) &&
    (ts.getModifiers(statement) ?? []).some(
      (modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword,
    )
  );
}

function isHttpMethod(name: string) {
  return (HTTP_METHODS as readonly string[]).includes(name);
}

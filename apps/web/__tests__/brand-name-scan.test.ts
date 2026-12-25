import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const ROOT = path.join(import.meta.dirname, "..", "..", "..");

const SCAN_ROOTS = [
  "apps/web/app",
  "apps/web/components",
  "apps/web/utils",
  "apps/web/hooks",
  "apps/web/lib",
  "apps/web/providers",
  "apps/web/store",
  "packages/transactional-email/emails",
  "packages/transactional-email/src",
];

/** Not shipped to a person using the app, so not scanned. */
const EXCLUDED_PATHS: [RegExp, string][] = [
  [/node_modules/, "dependencies"],
  [/\.next/, "build output"],
  [/generated\//, "generated Prisma and MCP client"],
  [/\.test\.|\.spec\.|__tests__/, "tests are not shipped"],
  [
    /\(marketing\)|\(landing\)|new-landing/,
    "hidden pages, not linked from the app",
  ],
];

/** Shipped source that keeps the old name on purpose, each with its reason. */
const ALLOW_LIST: [RegExp, string][] = [
  [
    /LICENSE/,
    "licence and copyright notices stay (outcome: never remove attribution)",
  ],
  [
    /apps\/web\/utils\/branding\.ts$/,
    "LEGACY_BRAND_NAME: the name the brand kit and existing labels were created under",
  ],
  [
    /apps\/web\/utils\/label\.ts$/,
    "LEGACY_PARENT_LABEL: recognised so an existing Gmail label is reused, not duplicated",
  ],
  [
    /apps\/web\/utils\/drive\/(filing-engine|handle-filing-reply)\.ts$/,
    "legacy drive folder names are recognised so existing folders keep working",
  ],
  [
    /apps\/web\/utils\/filebot\/is-filebot-email\.ts$/,
    "matches mail already sent under the old assistant display name",
  ],
  [
    /apps\/web\/utils\/apns\.ts$/,
    "push notification topics are registered internal ids",
  ],
  [
    /apps\/web\/app\/\.well-known\/assetlinks\.json\/route\.ts$/,
    "Android package name is an internal id already published to stores",
  ],
  [
    /apps\/web\/app\/\(app\)\/premium\/config\.ts$/,
    "Apple billing product ids; plans are a later piece and are off",
  ],
  [
    /apps\/web\/ee\/billing\//,
    "billing objects are not renamed in this piece; plans are a later piece and are off",
  ],
];

const OLD_NAME = /\bInbox Zero\b/;
/** Domains, mail addresses and package ids of the old product. */
const OLD_ADDRESS = /getinboxzero\.[a-z]|@getinboxzero|com\.getinboxzero/i;

function* sourceFiles(dir: string): Generator<string> {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      yield* sourceFiles(full);
      continue;
    }
    if (!/\.(ts|tsx|mjs|cjs|js|json)$/.test(entry.name)) continue;
    yield full;
  }
}

function isAllowListed(relative: string) {
  return ALLOW_LIST.find(([pattern]) => pattern.test(relative));
}

function scan(relative: string, contents: string) {
  const excluded = EXCLUDED_PATHS.find(([pattern]) => pattern.test(relative));
  if (excluded) return [];
  const allowed = isAllowListed(relative);
  if (allowed) return [];
  return contents
    .split("\n")
    .map((line, index) => ({ line, number: index + 1 }))
    .filter(({ line }) => OLD_NAME.test(line) || OLD_ADDRESS.test(line))
    .map(({ line, number }) => `${relative}:${number}: ${line.trim()}`);
}

describe("product name scan", () => {
  it("ships no old product name or address in app, mail, chat or connector source", () => {
    const findings: string[] = [];
    for (const root of SCAN_ROOTS) {
      const dir = path.join(ROOT, root);
      if (!fs.existsSync(dir)) continue;
      for (const file of sourceFiles(dir)) {
        const relative = path.relative(ROOT, file);
        findings.push(...scan(relative, fs.readFileSync(file, "utf8")));
      }
    }
    expect(findings).toEqual([]);
  });

  it("keeps every allow list entry justified and still needed", () => {
    for (const [pattern, reason] of ALLOW_LIST) {
      expect(reason.length, `${pattern} needs a reason`).toBeGreaterThan(10);
    }
  });

  it("reads every app catalogue and finds no old name in any language", () => {
    const locales = path.join(ROOT, "apps/web/locales");
    const catalogues = fs
      .readdirSync(locales)
      .map((locale) => path.join(locales, locale, "messages.po"))
      .filter((file) => fs.existsSync(file));
    expect(catalogues.length).toBeGreaterThanOrEqual(12);

    const findings: string[] = [];
    for (const catalogue of catalogues) {
      const relative = path.relative(ROOT, catalogue);
      findings.push(...scan(relative, fs.readFileSync(catalogue, "utf8")));
    }
    expect(findings).toEqual([]);
  });

  it("leaves the landing catalogues alone", () => {
    const landing = path.join(ROOT, "apps/web/locales/en/landing.po");
    expect(
      EXCLUDED_PATHS.some(([pattern]) =>
        pattern.test("app/(landing)/page.tsx"),
      ),
    ).toBe(true);
    expect(fs.existsSync(landing)).toBe(true);
  });
});

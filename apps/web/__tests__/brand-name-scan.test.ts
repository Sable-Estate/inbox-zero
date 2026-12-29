import fs from "node:fs";
import path from "node:path";
import { match } from "next/dist/compiled/path-to-regexp";
import { describe, expect, it } from "vitest";
import config from "../next.config";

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
  "apps/desktop/src",
  "apps/desktop/electron-builder.yml",
  "apps/desktop/package.json",
  "apps/gmail-extension/src",
  "packages/mail-ui/src",
  "packages/email-editor/src",
  "packages/image-proxy/src",
  "docs/slack/manifest.yaml",
];

/**
 * Folders of app/(landing) whose pages are hidden: next.config.ts sends each
 * address to the home screen. Every other folder there is scanned.
 */
const HIDDEN_LANDING_FOLDERS: { folder: string; address: string }[] = [
  { folder: "app", address: "/app" },
  { folder: "brand", address: "/brand" },
  { folder: "checkout-complete", address: "/checkout-complete" },
  { folder: "components", address: "/components/chat" },
  { folder: "home", address: "/home" },
  { folder: "l", address: "/l/es/pricing" },
  { folder: "oss-friends", address: "/oss-friends" },
  { folder: "pricing", address: "/pricing" },
  { folder: "thank-you", address: "/thank-you" },
];

/** Folders of app/(landing) whose pages are open and scanned. */
const OPEN_LANDING_FOLDERS = [
  "app-review",
  "connect-mailbox",
  "login",
  "logout",
  "mcp",
  "welcome",
  "welcome-redirect",
  "welcome-upgrade",
];

/** Not shipped to a person using the app, so not scanned. */
const EXCLUDED_PATHS: [RegExp, string][] = [
  [/node_modules/, "dependencies"],
  [/\.next/, "build output"],
  [/generated\//, "generated Prisma and MCP client"],
  [/\.test\.|\.spec\.|__tests__/, "tests are not shipped"],
  [
    new RegExp(
      `apps/web/app/\\(landing\\)/(${HIDDEN_LANDING_FOLDERS.map(({ folder }) => folder).join("|")})/`,
    ),
    "hidden pages: next.config.ts redirects each address to the home screen (see the redirect test below)",
  ],
  [
    /\(marketing\)|new-landing/,
    "private marketing pages and the sections only hidden pages use; nothing open links to them",
  ],
];

/** Shipped source that keeps the old name on purpose, each with its reason. */
const ALLOW_LIST: [RegExp, string, RegExp?][] = [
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
    /apps\/desktop\/src\/desktop\.ts$/,
    "DEFAULT_APP_URL is the address the installed app already talks to",
    /DEFAULT_APP_URL =/,
  ],
  [
    /apps\/desktop\/src\/main\.ts$/,
    "the application user model id is an internal id registered with Windows",
    /setAppUserModelId/,
  ],
  [
    /apps\/desktop\/src\/menu-bar-handoff\.ts$/,
    "the menu bar helper keeps its bundle id",
    /HELPER_BUNDLE_ID =/,
  ],
  [
    /apps\/desktop\/src\/user-data-path\.ts$/,
    "the data folder keeps the name it was created under so nobody is signed out",
  ],
  [
    /apps\/desktop\/package\.json$/,
    "author line stays (copyright and first authors)",
    /"author":/,
  ],
  [
    /apps\/desktop\/electron-builder\.yml$/,
    "the copyright line stays (copyright and first authors)",
    /^copyright:/,
  ],
  [
    /apps\/desktop\/electron-builder\.yml$/,
    "the app id is registered with the stores and the installed app",
    /^appId:/,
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
    /apps\/web\/app\/robots\.ts$/,
    "the docs sitemap address is already published to crawlers; the docs site keeps its address until the marketing piece",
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

/** Catalogue messages that keep the empty-inbox phrase, each with its reason. */
const EMPTY_INBOX_ALLOW_LIST: [RegExp, string][] = [
  [
    /^You've reached inbox zero$/,
    "the empty-inbox phrase: celebrating an empty inbox, not the product name",
  ],
];

const OLD_NAME = /\bInbox[ -]Zero\b/;
/** Catalogues spell the old name with a space, hyphen, underscore or joined. */
const CATALOGUE_OLD_NAME = /\binbox[ _-]?zero\b/i;
/** Domains, mail addresses and package ids of the old product. */
const OLD_ADDRESS = /getinboxzero\.[a-z]|@getinboxzero|com\.getinboxzero/i;

function* sourceFiles(dir: string): Generator<string> {
  if (fs.statSync(dir).isFile()) {
    yield dir;
    return;
  }
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      yield* sourceFiles(full);
      continue;
    }
    if (!/\.(ts|tsx|mjs|cjs|js|json|html|ya?ml)$/.test(entry.name)) continue;
    yield full;
  }
}

function isAllowListed(relative: string, line: string) {
  return ALLOW_LIST.find(
    ([pattern, , linePattern]) =>
      pattern.test(relative) && (!linePattern || linePattern.test(line)),
  );
}

function scan(relative: string, contents: string) {
  const excluded = EXCLUDED_PATHS.find(([pattern]) => pattern.test(relative));
  if (excluded) return [];
  return contents
    .split("\n")
    .map((line, index) => ({ line, number: index + 1 }))
    .filter(({ line }) => OLD_NAME.test(line) || OLD_ADDRESS.test(line))
    .filter(({ line }) => !isAllowListed(relative, line))
    .map(({ line, number }) => `${relative}:${number}: ${line.trim()}`);
}

function scanCatalogue(relative: string, contents: string) {
  const findings: string[] = [];
  let msgid = "";
  contents.split("\n").forEach((line, index) => {
    const msgidMatch = line.match(/^msgid "(.*)"/);
    if (msgidMatch) msgid = msgidMatch[1];
    const addressHit = OLD_ADDRESS.test(line);
    if (!CATALOGUE_OLD_NAME.test(line) && !addressHit) return;
    const emptyInbox = EMPTY_INBOX_ALLOW_LIST.some(([pattern]) =>
      pattern.test(msgid),
    );
    if (emptyInbox && !addressHit) return;
    findings.push(`${relative}:${index + 1}: ${line.trim()}`);
  });
  return findings;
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
      findings.push(
        ...scanCatalogue(relative, fs.readFileSync(catalogue, "utf8")),
      );
    }
    expect(findings).toEqual([]);
  });

  it("finds the old name in every spelling in a made-up catalogue", () => {
    for (const spelling of [
      "Inbox-Zero-Bot",
      "inbox_zero",
      "InboxZero",
      "INBOX ZERO",
    ]) {
      const catalogue = `msgid "A made-up greeting"\nmsgstr "${spelling} is here"\n`;
      const findings = scanCatalogue(
        "apps/web/locales/en/messages.po",
        catalogue,
      );
      expect(findings.length, `${spelling} must be found`).toBeGreaterThan(0);
    }
  });

  it("does not flag the new name in a made-up catalogue", () => {
    const catalogue =
      'msgid "A made-up greeting"\nmsgstr "Raven Elite is here"\n';
    expect(scanCatalogue("apps/web/locales/en/messages.po", catalogue)).toEqual(
      [],
    );
  });

  it("allows the empty-inbox phrase in a made-up catalogue", () => {
    const catalogue =
      'msgid "You\'ve reached inbox zero"\nmsgstr "Has llegado a inbox zero"\n';
    expect(scanCatalogue("apps/web/locales/en/messages.po", catalogue)).toEqual(
      [],
    );
  });

  it("keeps every empty-inbox allowance justified", () => {
    for (const [pattern, reason] of EMPTY_INBOX_ALLOW_LIST) {
      expect(reason.length, `${pattern} needs a reason`).toBeGreaterThan(10);
    }
  });

  it("scans the open landing pages and skips only the hidden folders", () => {
    const skipped = (relative: string) =>
      EXCLUDED_PATHS.some(([pattern]) => pattern.test(relative));
    for (const open of [
      "apps/web/app/(landing)/page.tsx",
      "apps/web/app/(landing)/error.tsx",
      "apps/web/app/(landing)/login/app-sign-in-error/page.tsx",
      "apps/web/app/(landing)/logout/page.tsx",
      "apps/web/app/(landing)/app-review/sign-in/page.tsx",
      "apps/web/app/(landing)/welcome-upgrade/page.tsx",
    ]) {
      expect(skipped(open), open).toBe(false);
    }
    expect(skipped("apps/web/app/(landing)/brand/page.tsx")).toBe(true);
    expect(skipped("apps/web/app/(landing)/l/[locale]/page.tsx")).toBe(true);
  });

  it("scans a made-up old name in the desktop app, the paper it ships with and the Slack manifest", () => {
    for (const file of [
      "apps/desktop/src/made-up.ts",
      "apps/desktop/electron-builder.yml",
      "apps/gmail-extension/src/made-up.ts",
      "packages/mail-ui/src/made-up.tsx",
      "packages/email-editor/src/made-up.ts",
      "packages/image-proxy/src/made-up.ts",
      "docs/slack/manifest.yaml",
    ]) {
      expect(scan(file, "name: Inbox Zero Mail").length, file).toBe(1);
    }
    expect(SCAN_ROOTS).toEqual(
      expect.arrayContaining([
        "apps/desktop/src",
        "apps/desktop/electron-builder.yml",
        "apps/desktop/package.json",
        "apps/gmail-extension/src",
        "packages/mail-ui/src",
        "packages/email-editor/src",
        "packages/image-proxy/src",
        "docs/slack/manifest.yaml",
      ]),
    );
  });

  it("reads every folder of app/(landing) from disk: each is scanned or redirected", async () => {
    const landing = path.join(ROOT, "apps/web/app/(landing)");
    const folders = fs
      .readdirSync(landing, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name);
    expect(folders.length).toBeGreaterThan(10);

    // next-axiom's handler overload types the export as a function, so narrow
    // the redirects member at runtime.
    const resolve = "redirects" in config ? config.redirects : undefined;
    const redirects = (
      typeof resolve === "function" ? await resolve.call(config) : []
    ) as { source: string; destination: string; permanent?: boolean }[];
    const hidden = new Map(
      HIDDEN_LANDING_FOLDERS.map(({ folder, address }) => [folder, address]),
    );

    const unaccounted: string[] = [];
    for (const folder of folders) {
      const relative = `apps/web/app/(landing)/${folder}/page.tsx`;
      const scanned = !EXCLUDED_PATHS.some(([pattern]) =>
        pattern.test(relative),
      );
      const address = hidden.get(folder);
      const redirected =
        address !== undefined &&
        redirects.some(
          (entry) =>
            entry.destination === "/automation" &&
            entry.permanent === false &&
            match(entry.source, { decode: decodeURIComponent })(address),
        );
      const nested = address === undefined ? undefined : `${address}/x/y`;
      const nestedRedirected =
        nested !== undefined &&
        redirects.some(
          (entry) =>
            entry.destination === "/automation" &&
            entry.permanent === false &&
            match(entry.source, { decode: decodeURIComponent })(nested),
        );
      if (scanned === (address !== undefined)) {
        unaccounted.push(`${folder}: scanned=${scanned}, hidden=${!!address}`);
      } else if (!scanned && !(redirected && nestedRedirected)) {
        unaccounted.push(
          `${folder}: skipped but ${address} or ${nested} is not redirected`,
        );
      } else if (scanned && !OPEN_LANDING_FOLDERS.includes(folder)) {
        unaccounted.push(
          `${folder}: neither in the hidden nor in the open list`,
        );
      }
    }
    expect(unaccounted).toEqual([]);
    for (const folder of OPEN_LANDING_FOLDERS)
      expect(folders, `${folder} is listed but gone`).toContain(folder);
    // A listed hidden folder that no longer exists is a stale exception.
    for (const folder of hidden.keys()) {
      expect(folders, `${folder} is listed but gone`).toContain(folder);
    }
  });

  it("keeps the landing catalogues", () => {
    const landing = path.join(ROOT, "apps/web/locales/en/landing.po");
    expect(fs.existsSync(landing)).toBe(true);
  });
});

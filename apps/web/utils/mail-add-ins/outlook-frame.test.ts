import { describe, expect, it, vi } from "vitest";

vi.mock("@sentry/nextjs", () => ({ withSentryConfig: (c: unknown) => c }));
vi.mock("next-axiom", () => ({ withAxiom: (c: unknown) => c }));

import nextConfig from "../../next.config";
import { OUTLOOK_ADDIN_PAGE_PATH } from "./outlook-frame";

type Rule = {
  source: string;
  headers: { key: string; value: string }[];
};

const SAMPLE_PATHS = [
  "/",
  "/login",
  "/welcome",
  "/api/user/me",
  "/api/auth/callback/microsoft",
  "/t/abcdefghijklmnopqrstuvwxyz012345",
  "/outlook-addin/script",
  "/outlook-addin/manifest.xml",
  "/outlook-addin/pane/extra",
  "/.well-known/microsoft-officeaddins-allowed.json",
];

describe("frame headers", () => {
  it("forbids frames on every page except the add-in page", async () => {
    const rules = await readHeaderRules();

    for (const path of SAMPLE_PATHS) {
      const frameHeaders = rulesFor(rules, path).flatMap((rule) =>
        rule.headers.filter(
          (h) =>
            h.key === "X-Frame-Options" ||
            (h.key === "Content-Security-Policy" &&
              h.value.includes("frame-ancestors")),
        ),
      );
      const csp = frameHeaders.filter(
        (h) => h.key === "Content-Security-Policy",
      );
      expect(csp, path).toHaveLength(1);
      expect(csp[0].value, path).toContain("frame-ancestors 'none'");
      expect(
        frameHeaders.filter((h) => h.key === "X-Frame-Options"),
        path,
      ).toEqual([{ key: "X-Frame-Options", value: "DENY" }]);
    }
  });

  it("lets only Outlook's origins frame the add-in page", async () => {
    const rules = await readHeaderRules();
    const matching = rulesFor(rules, OUTLOOK_ADDIN_PAGE_PATH);
    const headers = matching.flatMap((rule) => rule.headers);

    expect(headers.some((h) => h.key === "X-Frame-Options")).toBe(false);
    const csp = headers.filter((h) => h.key === "Content-Security-Policy");
    expect(csp).toHaveLength(1);
    const ancestors = csp[0].value.match(/frame-ancestors ([^;]+)/)?.[1];
    expect(ancestors?.split(" ").sort()).toEqual([
      "https://outlook.cloud.microsoft",
      "https://outlook.live.com",
      "https://outlook.office.com",
      "https://outlook.office365.com",
    ]);
  });
});

// withAxiom types the config as a function, but the mock above returns the
// plain config object, which is what next.config.ts builds.
async function readHeaderRules(): Promise<Rule[]> {
  const config: unknown = nextConfig;
  if (!hasHeadersRules(config)) throw new Error("next.config has no headers");
  return config.headers();
}

function hasHeadersRules(
  config: unknown,
): config is { headers: () => Promise<Rule[]> } {
  return (
    typeof config === "object" &&
    config !== null &&
    typeof (config as { headers?: unknown }).headers === "function"
  );
}

// Next turns "/((?!x).*)" into an unnamed regular-expression group.
function rulesFor(rules: Rule[], path: string) {
  return rules.filter((rule) => {
    if (!rule.source.includes("(")) {
      return (
        rule.source.replace(/\/:path\*$/, "") === path ||
        (rule.source.endsWith("/:path*") &&
          path.startsWith(rule.source.replace(/:path\*$/, "")))
      );
    }
    return new RegExp(`^${rule.source}$`).test(path);
  });
}

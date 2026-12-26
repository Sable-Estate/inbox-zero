import fs from "node:fs";
import path from "node:path";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import LandingLayout from "./layout";

vi.mock("@/components/ConversionAnalytics", () => ({
  ConversionAnalyticsScript: () => null,
  ConversionQueryParamEvents: () => null,
}));

// The pages a person can open without being signed in or sent home.
const OPEN_PAGES = [
  "login/page.tsx",
  "login/options/page.tsx",
  "login/microsoft-admin-consent/page.tsx",
  "mcp/login/page.tsx",
  "mcp/consent/page.tsx",
  "app-review/sign-in/page.tsx",
  "welcome/page.tsx",
  "welcome-redirect/page.tsx",
  "connect-mailbox/page.tsx",
  "welcome-upgrade/page.tsx",
];

describe("the line with the open source notices", () => {
  it("is rendered once by the layout all open pages share", async () => {
    const html = renderToStaticMarkup(
      await LandingLayout({ children: <p>Page body</p> }),
    );
    expect(html.match(/Open source notices/g)).toHaveLength(1);
    expect(html.indexOf("Page body")).toBeLessThan(
      html.indexOf("Open source notices"),
    );
  });

  it.each(
    OPEN_PAGES,
  )("%s stands under that layout and does not add it again", (page) => {
    const file = path.join(import.meta.dirname, page);
    expect(fs.existsSync(file), page).toBe(true);
    const own = [file, ...ownLayouts(path.dirname(file))].map((f) =>
      fs.readFileSync(f, "utf8"),
    );
    for (const source of own) expect(source).not.toContain("BasicFooterLine");
  });
});

// The layouts between a page and this folder's own layout.
function ownLayouts(dir: string) {
  const found: string[] = [];
  for (let d = dir; d !== import.meta.dirname; d = path.dirname(d)) {
    const layout = path.join(d, "layout.tsx");
    if (fs.existsSync(layout)) found.push(layout);
  }
  return found;
}

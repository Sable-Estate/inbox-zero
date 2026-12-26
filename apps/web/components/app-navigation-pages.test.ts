import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { getAppNavigation, getMoreItems } from "./app-navigation";

const APP_DIR = path.resolve(import.meta.dirname, "../app");
const ACCOUNT_ID = "account-1";

const allFlags = {
  chatRead: true,
  cleaner: true,
  integrations: true,
  meetingBriefs: true,
  meetingRecorder: true,
  smartFiling: true,
  google: true,
  feedback: true,
  hasOrganization: true,
  workflows: true,
  projects: true,
  contacts: true,
};

describe("navigation addresses", () => {
  it("each internal address is served by a page.tsx", () => {
    const routes = collectPageRoutes(APP_DIR);
    const team = { hasTeam: true, unreadCount: 0 };
    const items = [
      ...getAppNavigation(ACCOUNT_ID, allFlags),
      ...getMoreItems(ACCOUNT_ID, allFlags, team),
      ...getMoreItems(
        ACCOUNT_ID,
        { ...allFlags, hasOrganization: false },
        team,
      ),
    ];

    const unserved = items
      // An action item opens a dialog instead of going to its address.
      .filter((item) => !("external" in item && item.external) && !item.action)
      .filter((item) => item.href?.startsWith("/"))
      .filter(
        (item) => !routes.some((route) => matchesRoute(route, item.href ?? "")),
      )
      .map((item) => `${item.name}: ${item.href}`);

    if (unserved.length > 0) {
      throw new Error(`No page.tsx serves:\n  ${unserved.join("\n  ")}`);
    }
  });

  it("does not count an address of one part as the page of a mailbox", () => {
    const mailboxPage = ["[emailAccountId]"];
    expect(matchesRoute(mailboxPage, "/download")).toBe(false);
    expect(matchesRoute(mailboxPage, `/${ACCOUNT_ID}`)).toBe(true);
    expect(
      matchesRoute(["[emailAccountId]", "mail"], `/${ACCOUNT_ID}/mail`),
    ).toBe(true);
  });
});

function collectPageRoutes(dir: string, segments: string[] = []): string[][] {
  const routes: string[][] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      const isGroup = /^\(.*\)$/.test(entry.name);
      routes.push(
        ...collectPageRoutes(
          path.join(dir, entry.name),
          isGroup ? segments : [...segments, entry.name],
        ),
      );
    } else if (entry.name === "page.tsx") {
      routes.push(segments);
    }
  }
  return routes;
}

function matchesRoute(route: string[], href: string) {
  const parts = href.split("?")[0].split("/").filter(Boolean);
  if (parts.length !== route.length) return false;
  return route.every((segment, index) =>
    segment === "[emailAccountId]"
      ? parts[index] === ACCOUNT_ID
      : (segment.startsWith("[") && !segment.startsWith("[...")) ||
        segment === parts[index],
  );
}

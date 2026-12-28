import { match } from "next/dist/compiled/path-to-regexp";
import { describe, expect, it } from "vitest";
import { LANDING_LOCALES } from "@/utils/i18n/landing";
import { env } from "@/env";
import { SOURCE_REPOSITORY_URL } from "@/utils/source-repository";
import config from "./next.config";

type Redirect = {
  source: string;
  destination: string;
  permanent?: boolean;
};

const HOME_SCREEN = "/automation";

/** Hosts we own: this deployment and our public source repository. */
function ourHosts() {
  return new Set([
    new URL(env.NEXT_PUBLIC_BASE_URL).hostname,
    new URL(SOURCE_REPOSITORY_URL).hostname,
  ]);
}

async function redirects(): Promise<Redirect[]> {
  // The export is the config object, but next-axiom's handler overload types
  // it as a function, so narrow the redirects member at runtime.
  const resolve = "redirects" in config ? config.redirects : undefined;
  if (typeof resolve !== "function") throw new Error("redirects() is missing");
  return (await resolve.call(config)) as Redirect[];
}

describe("redirect list", () => {
  it("sends nobody to a site or store we do not own", async () => {
    const hosts = ourHosts();
    const offenders = (await redirects())
      .filter(({ destination }) => /^[a-z]+:\/\//i.test(destination))
      .filter(({ destination }) => !hosts.has(new URL(destination).hostname))
      .map(({ source, destination }) => `${source} -> ${destination}`);
    expect(offenders).toEqual([]);
  });

  it("has no old store or short-link destination anywhere in the list", async () => {
    const offenders = (await redirects())
      .map(({ source, destination }) => `${source} -> ${destination}`)
      .filter((entry) =>
        /getinboxzero|apps\.apple\.com|play\.google\.com/i.test(entry),
      );
    expect(offenders).toEqual([]);
  });

  it("takes the hidden pages to our home screen as temporary redirects", async () => {
    const list = await redirects();
    for (const source of [
      "/download",
      "/early-access",
      "/request-access",
      "/ios",
      "/android",
    ]) {
      const entry = list.find((redirect) => redirect.source === source);
      expect(entry, `${source} is still reachable`).toBeDefined();
      expect(entry?.destination).toBe(HOME_SCREEN);
      expect(entry?.permanent, `${source} must be temporary`).toBe(false);
    }
  });

  it("sends /github to our own public source repository", async () => {
    const entry = (await redirects()).find(
      (redirect) => redirect.source === "/github",
    );
    expect(entry?.destination).toBe(SOURCE_REPOSITORY_URL);
    expect(entry?.permanent).toBe(false);
  });
});

async function firstRedirectFor(pathname: string) {
  return (await redirects()).find(({ source }) =>
    match(source, { decode: decodeURIComponent })(pathname),
  );
}

describe("hidden landing pages", () => {
  const hiddenPaths = [
    "/app",
    "/app/x/y",
    "/home",
    "/home/x/y",
    "/brand/x/y",
    "/pricing/x/y",
    "/oss-friends/x/y",
    "/thank-you/x/y",
    "/checkout-complete/x/y",
    "/components",
    "/components/chat",
    ...LANDING_LOCALES.flatMap((locale) => [
      `/${locale}`,
      `/${locale}/pricing`,
      `/l/${locale}`,
      `/l/${locale}/about/team`,
    ]),
  ];

  it.each(
    hiddenPaths,
  )("%s ends on the home screen, temporarily", async (pathname) => {
    const entry = await firstRedirectFor(pathname);
    expect(entry, `${pathname} is still reachable`).toBeDefined();
    expect(entry?.destination).toBe(HOME_SCREEN);
    expect(entry?.permanent).toBe(false);
  });

  const openPaths = [
    "/clx9mailbox0001/automation",
    "/clx9mailbox0001",
    "/clx9mailbox0001/settings",
    "/login",
    "/login/error",
    "/logout",
    "/raven/continue",
    "/welcome",
    "/welcome-redirect",
    "/welcome-upgrade",
    "/connect-mailbox",
    "/mcp/login",
    "/mcp/consent",
    "/app-review/sign-in",
    "/automation",
    "/brand/inbox-zero-icon.png",
    "/brand/inbox-zero-wordmark-dark.svg",
    "/api/user/me",
    "/.well-known/x",
  ];

  it.each(openPaths)("%s stays open", async (pathname) => {
    const entry = await firstRedirectFor(pathname);
    expect(entry?.destination).not.toBe(HOME_SCREEN);
  });
});

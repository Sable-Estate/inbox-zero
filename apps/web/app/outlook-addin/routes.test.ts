import { beforeEach, describe, expect, it, vi } from "vitest";
import { GET as manifest } from "./manifest.xml/route";
import { GET as pane } from "./pane/route";
import { GET as script } from "./script/route";
import { GET as allowed } from "../.well-known/microsoft-officeaddins-allowed.json/route";

const settings = vi.hoisted(() => ({
  NEXT_PUBLIC_BASE_URL: "https://app.example.com",
  MICROSOFT_ADDIN_CLIENT_ID: undefined as string | undefined,
}));

vi.mock("@/env", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/env")>();
  return {
    ...original,
    env: new Proxy(original.env, {
      get: (target, key) =>
        key in settings
          ? settings[key as keyof typeof settings]
          : Reflect.get(target, key),
    }),
  };
});

const routes = { manifest, pane, script, allowed };

describe("Outlook add-in addresses", () => {
  beforeEach(() => {
    settings.MICROSOFT_ADDIN_CLIENT_ID = undefined;
  });

  it.each(
    Object.entries(routes),
  )("%s answers 404 without MICROSOFT_ADDIN_CLIENT_ID", async (_name, route) => {
    const response = await route();
    expect(response.status).toBe(404);
    expect(await response.text()).toBe("");
  });

  describe("with the client id set", () => {
    beforeEach(() => {
      settings.MICROSOFT_ADDIN_CLIENT_ID =
        "11111111-2222-3333-4444-555555555555";
    });

    it("serves the manifest", async () => {
      const response = await manifest();
      expect(response.headers.get("content-type")).toContain("xml");
      expect(await response.text()).toContain(
        "<Id>6d1f2a58-3b94-4c7e-9a05-b8e41c7d2f63</Id>",
      );
    });

    it("lets Outlook reuse the page and script when the server is slow or down", async () => {
      for (const route of [pane, script]) {
        const cache = (await route()).headers.get("cache-control");
        expect(cache).toContain("stale-if-error");
        expect(cache).not.toContain("no-store");
      }
    });

    it("serves a page that loads Office and the script and nothing else", async () => {
      const html = await (await pane()).text();
      expect(html).toContain("/outlook-addin/script");
      expect(html.match(/<script /g)).toHaveLength(2);
    });

    it("serves the script with its origin and no imports", async () => {
      const response = await script();
      const body = await response.text();
      expect(response.headers.get("content-type")).toContain("javascript");
      expect(
        body.startsWith('var RAVEN_ORIGIN = "https://app.example.com";'),
      ).toBe(true);
      expect(body).toContain("onMessageComposeHandler");
      expect(body).not.toMatch(/^\s*(import|export)\s/m);
    });

    it("lists its own domain for classic Outlook on Windows", async () => {
      expect(await (await allowed()).json()).toEqual({
        allowedDomains: ["https://app.example.com"],
        allowed: ["https://app.example.com/outlook-addin/script"],
      });
    });
  });
});

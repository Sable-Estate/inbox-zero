import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { buildManifest } from "./manifest";

describe("manifest", () => {
  const manifest = buildManifest("https://app.example.com");

  it("is Manifest V3 with a service worker and one content script", () => {
    expect(manifest.manifest_version).toBe(3);
    expect(manifest.background).toEqual({ service_worker: "background.js" });
    expect(manifest.content_scripts).toEqual([
      {
        matches: ["https://mail.google.com/*"],
        js: ["content.js"],
        run_at: "document_idle",
      },
    ]);
  });

  it("asks for the Gmail page and our own origin, nothing else", () => {
    expect(manifest.host_permissions).toEqual(["https://app.example.com/*"]);
    expect("permissions" in manifest).toBe(false);
    expect("optional_permissions" in manifest).toBe(false);
    expect("optional_host_permissions" in manifest).toBe(false);
    expect("externally_connectable" in manifest).toBe(false);
  });

  it("names none of the permissions it must not have", () => {
    const text = JSON.stringify(manifest);
    for (const name of [
      "tabs",
      "cookies",
      "storage",
      "webRequest",
      "history",
    ]) {
      expect(text).not.toContain(`"${name}"`);
    }
  });

  it("declares a 128 pixel icon, and the file is one", () => {
    expect(manifest.icons).toEqual({ "128": "icon.png" });
    const png = readFileSync("assets/icon-128.png");
    expect([png.readUInt32BE(16), png.readUInt32BE(20)]).toEqual([128, 128]);
  });

  it("uses only the origin, whatever address it is given", () => {
    expect(
      buildManifest("https://app.example.com/some/path?x=1").host_permissions,
    ).toEqual(["https://app.example.com/*"]);
  });
});

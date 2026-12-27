import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { mailClientManifestSchema } from "@/utils/mcp/mail-client-contract";

const out = mkdtempSync(path.join(tmpdir(), "raven-viewer-"));
const script = path.join(process.cwd(), "scripts/build-mcp-app.mjs");

function build() {
  execFileSync(process.execPath, [script], {
    env: { ...process.env, RAVEN_MCP_APP_OUT: out },
    stdio: "pipe",
  });
  const html = readFileSync(path.join(out, "mail.html"), "utf8");
  const manifest = mailClientManifestSchema.parse(
    JSON.parse(readFileSync(path.join(out, "manifest.json"), "utf8")),
  );
  return { html, manifest };
}

describe("the viewer build", () => {
  afterAll(() => rmSync(out, { recursive: true, force: true }));

  it("writes mail.html and a manifest that declares the two-call send", () => {
    const { html, manifest } = build();
    expect(html.startsWith("<!doctype html>")).toBe(true);
    expect(manifest.sendFlow).toBe("two-call");
  });

  it("puts the hash of the file in the address, so no app shows an old copy", () => {
    const { html, manifest } = build();
    const hash = createHash("sha256").update(html).digest("hex");
    expect(manifest.resourceUri).toMatch(
      /^ui:\/\/raven\/viewer-[0-9a-f]{16}\.html$/,
    );
    expect(
      hash.startsWith(
        manifest.resourceUri.match(/viewer-([0-9a-f]{16})/)?.[1] ?? "x",
      ),
    ).toBe(true);
  });

  it("keeps the file under 600 KB", () => {
    expect(Buffer.byteLength(build().html)).toBeLessThan(600 * 1024);
  });
});

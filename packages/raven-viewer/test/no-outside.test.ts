// @vitest-environment node
import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { buildViewerHtml, SIZE_LIMIT_BYTES } from "../build.mjs";

const root = path.resolve(import.meta.dirname, "..");

function sources(directory: string): string[] {
  return readdirSync(directory).flatMap((name) => {
    const full = path.join(directory, name);
    return statSync(full).isDirectory()
      ? sources(full)
      : /\.(ts|tsx|css)$/.test(name) && !/\.test\./.test(name)
        ? [full]
        : [];
  });
}

describe("the viewer reaches no outside address", () => {
  it("has no network calls of its own in its source", () => {
    const text = sources(path.join(root, "src"))
      .map((file) => readFileSync(file, "utf8"))
      .join("\n");
    expect(text).not.toMatch(/\bfetch\s*\(/);
    expect(text).not.toMatch(
      /XMLHttpRequest|WebSocket|EventSource|sendBeacon|importScripts/,
    );
    expect(text).not.toMatch(/url\(\s*["']?https?:/i);
    expect(text).not.toMatch(/@import/);
  });

  it("builds one file that loads nothing and stays under 600 KB", async () => {
    const html = await buildViewerHtml();
    expect(Buffer.byteLength(html)).toBeLessThan(SIZE_LIMIT_BYTES);
    expect(html).not.toMatch(/<script[^>]*\ssrc=/i);
    expect(html).not.toMatch(
      /<link[^>]*rel=["']?(stylesheet|preload|modulepreload|prefetch)/i,
    );
    expect(html).not.toMatch(/(?:src|href|action|poster|data)=["']https?:/i);
    expect(html).not.toMatch(/@import|url\(\s*["']?https?:/i);
    expect(html).not.toMatch(
      /\bnew\s+(WebSocket|EventSource|XMLHttpRequest)\b/,
    );
  });
});

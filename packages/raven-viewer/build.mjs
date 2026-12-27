import { createHash } from "node:crypto";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

export const SIZE_LIMIT_BYTES = 600 * 1024;
const here = path.dirname(fileURLToPath(import.meta.url));

/**
 * Bundles the viewer into one self-contained HTML file: its script and styles
 * are inline and it refers to no outside address.
 */
export async function buildViewerHtml() {
  const result = await build({
    entryPoints: [path.join(here, "src/main.tsx")],
    bundle: true,
    write: false,
    minify: true,
    format: "iife",
    target: "es2022",
    jsx: "automatic",
    platform: "browser",
    legalComments: "none",
    loader: { ".css": "text" },
    define: { "process.env.NODE_ENV": '"production"' },
    outdir: path.join(here, "dist"),
  });
  const script = result.outputFiles[0].text.replace(
    /<\/script/gi,
    "<\\/script",
  );
  const css = await readFile(path.join(here, "src/styles.css"), "utf8");
  const style = css
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/\s+/g, " ")
    .replace(/\s*([{};:,>])\s*/g, "$1");
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover"><meta name="color-scheme" content="light dark"><title>Raven Elite</title><style>${style}</style></head><body><div id="root"></div><script>${script}</script></body></html>`;
  if (Buffer.byteLength(html) > SIZE_LIMIT_BYTES)
    throw new Error(
      `The viewer is ${Buffer.byteLength(html)} bytes; the limit is ${SIZE_LIMIT_BYTES}.`,
    );
  return html;
}

/** Writes mail.html and manifest.json for the server, with the file's hash in the address. */
export async function writeMcpApp(directory) {
  const html = await buildViewerHtml();
  const hash = createHash("sha256").update(html).digest("hex").slice(0, 16);
  await mkdir(directory, { recursive: true });
  await writeFile(path.join(directory, "mail.html"), html);
  await writeFile(
    path.join(directory, "manifest.json"),
    `${JSON.stringify({ resourceUri: `ui://raven/viewer-${hash}.html`, sendFlow: "two-call" }, null, 2)}\n`,
  );
  return { bytes: Buffer.byteLength(html), hash };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const out = path.join(here, "dist");
  await rm(out, { recursive: true, force: true });
  const { bytes } = await writeMcpApp(out);
  console.log(`raven-viewer: ${bytes} bytes (limit ${SIZE_LIMIT_BYTES})`);
}

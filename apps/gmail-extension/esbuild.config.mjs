import { copyFile, mkdir, writeFile } from "node:fs/promises";
import * as esbuild from "esbuild";

const address = process.env.RAVEN_ORIGIN;
if (!address) {
  throw new Error(
    "Set RAVEN_ORIGIN to the address of your server, for example https://mail.example.com",
  );
}
const url = new URL(address);
const isLocalTest =
  url.protocol === "http:" &&
  (url.hostname === "localhost" || url.hostname === "127.0.0.1");
if (url.protocol !== "https:" && !isLocalTest) {
  throw new Error(
    `RAVEN_ORIGIN must start with https:// (got "${address}"). The mailbox address is sent to it.`,
  );
}
const origin = url.origin;

const shared = {
  bundle: true,
  platform: "browser",
  format: "iife",
  target: "chrome120",
  minify: false,
  define: { __RAVEN_ORIGIN__: JSON.stringify(origin) },
};

await mkdir("dist", { recursive: true });
await esbuild.build({
  ...shared,
  entryPoints: { content: "src/content.ts", background: "src/background.ts" },
  outdir: "dist",
});

// The manifest is built by the same code the tests check.
const manifestModule = await esbuild.build({
  entryPoints: ["src/manifest.ts"],
  bundle: true,
  format: "esm",
  write: false,
});
const { buildManifest } = await import(
  `data:text/javascript;base64,${Buffer.from(manifestModule.outputFiles[0].text).toString("base64")}`
);
await writeFile(
  "dist/manifest.json",
  `${JSON.stringify(buildManifest(origin), null, 2)}\n`,
);
await copyFile("../web/public/icons/icon-192x192.png", "dist/icon.png");

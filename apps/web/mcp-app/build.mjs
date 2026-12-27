import path from "node:path";
import { fileURLToPath } from "node:url";
import { writeMcpApp } from "../../../packages/raven-viewer/build.mjs";

// Builds the viewer (packages/raven-viewer) into generated/mcp-app, where the
// server finds mail.html and manifest.json.
const here = path.dirname(fileURLToPath(import.meta.url));
const out =
  process.env.RAVEN_MCP_APP_OUT ?? path.join(here, "../generated/mcp-app");
const { bytes, hash } = await writeMcpApp(out);
// biome-ignore lint/suspicious/noConsole: build output
console.log(`mcp-app: viewer ${hash} written, ${bytes} bytes`);

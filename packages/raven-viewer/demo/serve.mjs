import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { buildViewerHtml } from "../build.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const TYPES = { ".html": "text/html", ".js": "text/javascript" };

// What a real host sends with the viewer: the policy of an MCP App resource
// that asks for no outside address, and the sandbox of the frame it runs in.
export const VIEWER_CSP = [
  "default-src 'none'",
  "script-src 'self' 'unsafe-inline'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data:",
  "media-src 'self' data:",
  "connect-src 'none'",
  "frame-src 'none'",
  "object-src 'none'",
  "base-uri 'none'",
].join("; ");
export const FRAME_SANDBOX = "allow-scripts allow-same-origin allow-forms";

/** Serves the demo host and the built viewer; returns the server and its address. */
export async function startDemo(port = 0) {
  const server = createServer(async (request, response) => {
    const url = new URL(request.url ?? "/", "http://localhost");
    try {
      if (url.pathname === "/viewer.html") {
        response.writeHead(200, {
          "content-type": "text/html",
          "content-security-policy": VIEWER_CSP,
        });
        response.end(await buildViewerHtml());
        return;
      }
      const name =
        url.pathname === "/"
          ? "index.html"
          : url.pathname.replace(/^\/demo\//, "");
      if (!/^[a-z.-]+$/i.test(name)) throw new Error("not found");
      response.writeHead(200, {
        "content-type": TYPES[path.extname(name)] ?? "text/plain",
      });
      response.end(await readFile(path.join(here, name)));
    } catch {
      response.writeHead(404).end("Not found");
    }
  });
  await new Promise((resolve) => server.listen(port, "127.0.0.1", resolve));
  return { server, origin: `http://127.0.0.1:${server.address().port}` };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const { origin } = await startDemo(Number(process.env.PORT ?? 4173));
  console.log(`Raven Elite viewer demo: ${origin}`);
}

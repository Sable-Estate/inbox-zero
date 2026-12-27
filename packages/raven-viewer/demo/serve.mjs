import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { buildViewerHtml } from "../build.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const TYPES = { ".html": "text/html", ".js": "text/javascript" };

/** Serves the demo host and the built viewer; returns the server and its address. */
export async function startDemo(port = 0) {
  const server = createServer(async (request, response) => {
    const url = new URL(request.url ?? "/", "http://localhost");
    try {
      if (url.pathname === "/viewer.html") {
        response.writeHead(200, { "content-type": "text/html" });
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
  // biome-ignore lint/suspicious/noConsole: tells where the demo runs
  console.log(`Raven Elite viewer demo: ${origin}`);
}

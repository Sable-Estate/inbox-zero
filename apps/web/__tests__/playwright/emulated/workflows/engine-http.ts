import { createServer, type Server } from "node:http";
import { FakeEngine } from "@/__tests__/helpers/engine-fake";

// The fake engine behind a small local http server, so the running app talks
// to it as to the real one. The keys are made up; start the app with
// ENGINE_URL, ENGINE_SERVICE_KEY and ENGINE_CLAIM_KEY set to the same values.
export const FAKE_ENGINE_PORT = 4599;
export const FAKE_ENGINE_SERVICE_KEY = "made-up-service-key";
export const FAKE_ENGINE_CLAIM_KEY = "made-up-claim-key-of-32-characters!!";

export function startFakeEngineServer() {
  const engine = new FakeEngine(FAKE_ENGINE_SERVICE_KEY, FAKE_ENGINE_CLAIM_KEY);
  const server: Server = createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk as Buffer);
    const body = Buffer.concat(chunks).toString();
    const headers = Object.fromEntries(
      Object.entries(request.headers).map(([k, v]) => [k, String(v)]),
    );
    try {
      const answer = await engine.fetch(
        `http://127.0.0.1:${FAKE_ENGINE_PORT}${request.url}`,
        {
          method: request.method,
          headers,
          body: body || undefined,
        },
      );
      response.writeHead(answer.status, { "content-type": "application/json" });
      response.end(await answer.text());
    } catch {
      response.writeHead(502);
      response.end();
    }
  });
  return new Promise<{ engine: FakeEngine; close: () => Promise<void> }>(
    (resolve) =>
      server.listen(FAKE_ENGINE_PORT, "127.0.0.1", () =>
        resolve({
          engine,
          close: () => new Promise((done) => server.close(() => done())),
        }),
      ),
  );
}

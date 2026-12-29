import assert from "node:assert/strict";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import { afterEach, describe, mock, test } from "node:test";
import { runRegularCall } from "./regular-call-runner.mjs";

const PATH = "/api/test-call";
const EVERY_MS = 20;

describe("lease renewal of a regular call", () => {
  const servers = [];
  afterEach(async () => {
    for (const { srv, pending } of servers.splice(0)) {
      for (const res of pending) res.writeHead(200).end();
      srv.closeAllConnections();
      await new Promise((resolve) => srv.close(resolve));
    }
  });

  // Answers each request only when the test says so.
  async function web() {
    const pending = [];
    const srv = http.createServer((_req, res) => pending.push(res));
    await new Promise((resolve) => srv.listen(0, "127.0.0.1", resolve));
    servers.push({ srv, pending });
    return {
      url: `http://127.0.0.1:${srv.address().port}`,
      async answer(status = 200) {
        while (!pending.length) await sleep(5);
        pending.shift().writeHead(status).end("x");
      },
    };
  }

  function setup(evalReply) {
    const renewals = [];
    const lines = { log: [], error: [] };
    const connection = {
      set: async () => "OK",
      eval(_script, _keys, ...args) {
        if (args.length === 4) return Promise.resolve(1);
        renewals.push(args);
        return evalReply(renewals.length);
      },
    };
    const run = (url) =>
      runRegularCall({
        call: { path: PATH, timeLimitSeconds: 5 },
        connection,
        internalApiUrl: url,
        cronSecret: "s",
        log: (line) => lines.log.push(line),
        logError: (line) => lines.error.push(line),
        renewEveryMs: EVERY_MS,
      });
    return { renewals, lines, run };
  }

  test("1: renewals go on and nothing is reported", async () => {
    const t = setup(async () => 1);
    const w = await web();
    const done = t.run(w.url);
    await waitUntil(() => t.renewals.length >= 3);
    await w.answer(200);
    assert.deepEqual(await done, { skipped: false });
    assert.deepEqual(t.lines.error, []);
    assert.ok(!t.lines.log.some((l) => /lease/.test(l)));
  });

  test("errors are reported once with the code and not the message, then renewals go on", async () => {
    const t = setup((n) => {
      if (n <= 2) {
        const error = new Error("connect to 10.1.2.3:6379 failed");
        error.code = "ECONNRESET";
        return Promise.reject(error);
      }
      return Promise.resolve(1);
    });
    const w = await web();
    const done = t.run(w.url);
    await waitUntil(() => t.renewals.length >= 5);
    await w.answer(200);
    await done;
    assert.deepEqual(t.lines.error, [
      `[regular-calls] lease not renewed ${PATH} ECONNRESET\n`,
    ]);
    assert.ok(!t.lines.error.join("").includes("10.1.2.3"));
  });

  test("no answer: one renewal stays open, one report, renewals go on after the answer", async () => {
    let release;
    const t = setup((n) =>
      n === 1
        ? new Promise((resolve) => (release = resolve))
        : Promise.resolve(1),
    );
    const w = await web();
    const done = t.run(w.url);
    await sleep(EVERY_MS * 6);
    assert.equal(t.renewals.length, 1);
    assert.deepEqual(t.lines.error, [
      `[regular-calls] lease not renewed ${PATH} NoAnswer\n`,
    ]);
    release(1);
    await waitUntil(() => t.renewals.length >= 3);
    await w.answer(200);
    await done;
    assert.equal(t.lines.error.length, 1);
  });

  test("2: one 'taken again' line and renewals go on", async () => {
    const t = setup(async (n) => (n === 1 ? 2 : 1));
    const w = await web();
    const done = t.run(w.url);
    await waitUntil(() => t.renewals.length >= 3);
    await w.answer(200);
    await done;
    assert.deepEqual(
      t.lines.log.filter((l) => /lease/.test(l)),
      [`[regular-calls] lease taken again ${PATH}`],
    );
    assert.deepEqual(t.lines.error, []);
  });

  test("0: one 'lease lost' line and no further renewal; a 500 still throws", async () => {
    const t = setup(async () => 0);
    const w = await web();
    const done = t.run(w.url);
    await waitUntil(() => t.lines.error.length === 1);
    await sleep(EVERY_MS * 5);
    assert.equal(t.renewals.length, 1);
    assert.deepEqual(t.lines.error, [`[regular-calls] lease lost ${PATH}\n`]);
    await w.answer(500);
    await assert.rejects(done, /failed/);
  });

  for (const [name, reply] of [
    ["null", null],
    ["undefined", undefined],
    ['"0"', "0"],
  ]) {
    test(`a reply of ${name} is reported once as unexpected and renewals go on`, async () => {
      const t = setup(async (n) => (n <= 2 ? reply : 1));
      const w = await web();
      const done = t.run(w.url);
      await waitUntil(() => t.renewals.length >= 5);
      await w.answer(200);
      await done;
      assert.deepEqual(t.lines.error, [
        `[regular-calls] lease not renewed ${PATH} UnexpectedReply\n`,
      ]);
      assert.ok(!t.lines.error.join("").includes("lease lost"));
    });
  }

  test("a 200 after errors or a lost lease still returns not skipped", async () => {
    for (const reply of [async () => 0, () => Promise.reject(new Error("x"))]) {
      const t = setup(reply);
      const w = await web();
      const done = t.run(w.url);
      await waitUntil(() => t.lines.error.length >= 1);
      await w.answer(200);
      assert.deepEqual(await done, { skipped: false });
    }
  });
});

describe("a regular call that cannot connect", () => {
  const closers = [];
  afterEach(async () => {
    mock.restoreAll();
    for (const close of closers.splice(0)) await close();
  });

  async function listen(server) {
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    closers.push(async () => {
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(resolve));
    });
    return server.address().port;
  }

  // Counts what reaches the web app; answers 200 unless told otherwise.
  async function web(handler = (_req, res) => res.writeHead(200).end("x")) {
    const hits = [];
    const port = await listen(
      http.createServer((req, res) => {
        hits.push(req.url);
        handler(req, res);
      }),
    );
    return { port, hits };
  }

  // Wraps the client's request; `firstOptions` apply to the first try only,
  // and every later try resolves its host name to the local server.
  function spy(client, firstOptions = {}, laterOptions = { lookup: goodLookup }) {
    const requests = [];
    const original = client.request;
    mock.method(client, "request", (target, options, callback) => {
      const merged = {
        ...options,
        ...(requests.length === 0 ? firstOptions : laterOptions),
      };
      const request = original.call(client, target, merged, callback);
      requests.push({ options: merged, request });
      return request;
    });
    return requests;
  }

  function run(url, extra = {}) {
    const lines = { log: [], error: [] };
    const { timeLimitSeconds = 5, ...rest } = extra;
    const result = runRegularCall({
      call: { path: PATH, timeLimitSeconds },
      connection: { set: async () => "OK", eval: async () => 1 },
      internalApiUrl: url,
      cronSecret: "s",
      log: (line) => lines.log.push(line),
      logError: (line) => lines.error.push(line),
      renewEveryMs: 1000,
      retryEveryMs: 20,
      retryForMs: 3000,
      ...rest,
    });
    return { lines, result };
  }

  for (const code of ["ETIMEDOUT", "ENETUNREACH", "EHOSTUNREACH"]) {
    test(`${code} before the connection is tried again and succeeds`, async () => {
      const w = await web();
      const requests = spy(http, { lookup: failingLookup(code) });
      const t = run(`http://app.test:${w.port}`);
      assert.deepEqual(await t.result, { skipped: false });
      assert.equal(requests.length, 2);
      assert.equal(w.hits.length, 1);
      assert.deepEqual(t.lines.error, []);
    });
  }

  test("a socket that fails before it connects is tried again", async () => {
    const w = await web();
    const requests = spy(http, {
      createConnection: () => {
        const socket = new net.Socket();
        process.nextTick(() => socket.destroy(codeError("ETIMEDOUT")));
        return socket;
      },
    });
    const t = run(`http://127.0.0.1:${w.port}`);
    assert.deepEqual(await t.result, { skipped: false });
    assert.equal(requests.length, 2);
    assert.equal(w.hits.length, 1);
  });

  test("the time limit ending before the connection is tried again", async () => {
    const w = await web();
    const requests = spy(http, { lookup: () => {} });
    const t = run(`http://app.test:${w.port}`, { timeLimitSeconds: 0.1 });
    assert.deepEqual(await t.result, { skipped: false });
    assert.equal(requests.length, 2);
    assert.equal(w.hits.length, 1);
  });

  test("https to a server that closes every connection is tried again, then fails once", async () => {
    let connections = 0;
    const port = await listen(
      net.createServer((socket) => {
        connections += 1;
        socket.destroy();
      }),
    );
    const requests = spy(https);
    const t = run(`https://127.0.0.1:${port}`, { retryForMs: 200 });
    await assert.rejects(t.result, /failed/);
    assert.ok(requests.length > 1);
    assert.ok(connections > 1);
    assert.equal(
      t.lines.error.filter((l) => l.includes("failed")).length,
      1,
    );
  });

  test("the request gives each address 5 seconds to connect", async () => {
    const w = await web();
    const requests = spy(http);
    await run(`http://127.0.0.1:${w.port}`).result;
    assert.equal(requests[0].options.autoSelectFamilyAttemptTimeout, 5000);
  });

  test("a connection that never succeeds is tried until retryForMs, then fails once", async () => {
    const failing = { lookup: failingLookup("ETIMEDOUT") };
    const requests = spy(http, failing, failing);
    const t = run("http://app.test:9", { retryForMs: 200 });
    await assert.rejects(t.result, /failed/);
    const tries = requests.length;
    await sleep(100);
    assert.equal(requests.length, tries);
    assert.ok(tries > 1 && tries < 20);
    assert.equal(
      t.lines.error.filter((l) => /failed \/api\/test-call ETIMEDOUT/.test(l))
        .length,
      1,
    );
  });

  test("shutdown while connecting ends the call without another try", async () => {
    const requests = spy(http, { lookup: () => {} });
    const controller = new AbortController();
    const t = run("http://app.test:9", { signal: controller.signal });
    await sleep(50);
    controller.abort();
    await assert.rejects(t.result, /failed/);
    assert.equal(requests.length, 1);
    assert.match(t.lines.error.join(""), /failed \/api\/test-call Aborted/);
  });

  test("a connection reset after the connection is not tried again", async () => {
    const w = await web((req) => req.socket.destroy());
    const requests = spy(http);
    const t = run(`http://127.0.0.1:${w.port}`);
    await assert.rejects(t.result, /failed/);
    assert.equal(requests.length, 1);
    assert.equal(w.hits.length, 1);
    assert.match(t.lines.error.join(""), /ECONNRESET|hang up|aborted/i);
  });

  test("a time-out error after the connection is not tried again", async () => {
    const w = await web(() => {});
    const requests = spy(http);
    const t = run(`http://127.0.0.1:${w.port}`);
    await waitUntil(() => w.hits.length === 1);
    requests[0].request.destroy(codeError("ETIMEDOUT"));
    await assert.rejects(t.result, /failed/);
    assert.equal(requests.length, 1);
    assert.match(t.lines.error.join(""), /failed \/api\/test-call ETIMEDOUT/);
  });

  test("a second call on a reused connection that the server cuts is not tried again", async () => {
    let cut = false;
    const w = await web((req, res) => {
      if (cut) return req.socket.destroy();
      res.writeHead(200, { connection: "keep-alive" }).end("x");
    });
    const requests = spy(http);
    assert.deepEqual(await run(`http://127.0.0.1:${w.port}`).result, {
      skipped: false,
    });
    cut = true;
    const t = run(`http://127.0.0.1:${w.port}`);
    await assert.rejects(t.result, /failed/);
    assert.equal(requests.length, 2);
    assert.equal(requests[1].request.reusedSocket, true);
    assert.equal(w.hits.length, 2);
  });

  test("a server that takes the request and never answers ends with the time limit", async () => {
    const w = await web(() => {});
    const requests = spy(http);
    const t = run(`http://127.0.0.1:${w.port}`, { timeLimitSeconds: 0.2 });
    await assert.rejects(t.result, /failed/);
    assert.equal(requests.length, 1);
    assert.equal(w.hits.length, 1);
    assert.match(t.lines.error.join(""), /failed \/api\/test-call TimeLimit/);
  });
});

function goodLookup(_host, options, callback) {
  if (options?.all) callback(null, [{ address: "127.0.0.1", family: 4 }]);
  else callback(null, "127.0.0.1", 4);
}

function failingLookup(code) {
  return (_host, _options, callback) =>
    process.nextTick(callback, codeError(code));
}

function codeError(code) {
  return Object.assign(new Error(code), { code });
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitUntil(condition, timeoutMs = 3000) {
  const start = Date.now();
  while (!condition()) {
    if (Date.now() - start > timeoutMs) throw new Error("timed out");
    await sleep(5);
  }
}

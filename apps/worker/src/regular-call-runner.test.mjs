import assert from "node:assert/strict";
import http from "node:http";
import { afterEach, describe, test } from "node:test";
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

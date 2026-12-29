import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import http from "node:http";
import { after, afterEach, before, describe, test } from "node:test";
import { Queue } from "bullmq";
import IORedis from "ioredis";
import { DEFAULT_QUEUES } from "./queues.mjs";
import { REGULAR_CALLS_QUEUE, startWorkerRuntime } from "./runtime.mjs";

// Needs a real Redis: WORKER_TEST_REDIS_URL=redis://127.0.0.1:6399 node --test
const REDIS_URL = process.env.WORKER_TEST_REDIS_URL;
const SECRET = "test-secret-value";
const skip = REDIS_URL ? false : "WORKER_TEST_REDIS_URL is not set";
const EVERY_SECOND = "* * * * * *";

describe("regular calls on a real Redis", { skip }, () => {
  let redis;
  const open = [];
  const servers = [];
  let captured = [];
  const realOut = process.stdout.write.bind(process.stdout);
  const realErr = process.stderr.write.bind(process.stderr);

  before(() => {
    redis = new IORedis(REDIS_URL);
  });
  afterEach(async () => {
    process.stdout.write = realOut;
    process.stderr.write = realErr;
    while (open.length) await open.pop().close();
    while (servers.length) await closeServer(servers.pop());
    await redis.flushall();
  });
  after(async () => {
    await redis.quit();
  });

  function capture() {
    captured = [];
    const keepOwn =
      (real) =>
      (chunk, ...rest) => {
        if (/^\[(regular-calls|worker)\]/.test(String(chunk))) {
          captured.push(String(chunk));
          return true;
        }
        return real(chunk, ...rest);
      };
    process.stdout.write = keepOwn(realOut);
    process.stderr.write = keepOwn(realErr);
  }

  async function server(handler) {
    const hits = [];
    let inFlight = 0;
    let maxInFlight = 0;
    const srv = http.createServer(async (req, res) => {
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      hits.push({
        path: req.url,
        method: req.method,
        auth: req.headers.authorization,
        at: Date.now(),
      });
      res.on("close", () => inFlight--);
      await handler(req, res, hits.length);
    });
    await new Promise((resolve) => srv.listen(0, "127.0.0.1", resolve));
    servers.push(srv);
    return {
      url: `http://127.0.0.1:${srv.address().port}`,
      port: srv.address().port,
      srv,
      hits,
      get maxInFlight() {
        return maxInFlight;
      },
    };
  }

  async function start(url, calls, extra = {}) {
    const { options, ...env } = extra;
    const runtime = await startWorkerRuntime({
      env: {
        REDIS_URL,
        INTERNAL_API_KEY: "key",
        INTERNAL_API_URL: url,
        CRON_SECRET: SECRET,
        WORKER_QUEUES: "unused-queue",
        ...env,
      },
      regularCalls: calls,
      regularCallOptions: options,
    });
    open.push(runtime);
    return runtime;
  }

  const ok = (_req, res) => res.writeHead(200).end("fine");
  const call = (path, schedule = EVERY_SECOND, timeLimitSeconds = 5) => ({
    path,
    schedule,
    timeLimitSeconds,
  });

  test("two workers make one call per time, with the bearer secret", async () => {
    const web = await server(async (_req, res) => {
      await sleep(150);
      ok(_req, res);
    });
    const calls = [call("/api/a", "*/2 * * * * *")];
    await start(web.url, calls);
    await start(web.url, calls);
    await sleep(6500);
    const buckets = web.hits.map((hit) => Math.floor(hit.at / 2000));
    assert.ok(web.hits.length >= 2);
    assert.equal(new Set(buckets).size, buckets.length);
    assert.ok(web.hits.every((hit) => hit.method === "GET"));
    assert.ok(web.hits.every((hit) => hit.auth === `Bearer ${SECRET}`));
  });

  test("a call longer than its interval skips the times that come meanwhile", async () => {
    const web = await server(async (_req, res) => {
      await sleep(2600);
      ok(_req, res);
    });
    capture();
    await start(web.url, [call("/api/slow"), call("/api/idle", "0 0 1 1 *")]);
    await sleep(3000);
    assert.equal(web.maxInFlight, 1);
    assert.equal(web.hits.length, 1);
    assert.match(captured.join(""), /skipped \/api\/slow/);
  });

  test("a slow address does not hold up a fast one", async () => {
    const web = await server(async (req, res) => {
      if (req.url === "/api/slow") await sleep(3500);
      ok(req, res);
    });
    await start(web.url, [call("/api/slow"), call("/api/fast")]);
    await sleep(3200);
    assert.equal(web.hits.filter((h) => h.path === "/api/slow").length, 1);
    assert.ok(web.hits.filter((h) => h.path === "/api/fast").length >= 2);
  });

  test("a worker killed in the middle of a call frees the address by lease expiry, and the call is not repeated", async () => {
    const web = await server(async (_req, res) => {
      await sleep(30_000);
      ok(_req, res);
    });
    const child = spawn(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `import { startWorkerRuntime } from ${JSON.stringify(
          new URL("./runtime.mjs", import.meta.url).href,
        )};
         await startWorkerRuntime({ env: process.env, regularCalls: [{ path: "/api/killed", schedule: "* * * * * *", timeLimitSeconds: 60 }] });`,
      ],
      {
        env: {
          ...process.env,
          REDIS_URL,
          INTERNAL_API_KEY: "key",
          INTERNAL_API_URL: web.url,
          CRON_SECRET: SECRET,
          WORKER_QUEUES: "unused-queue",
        },
        stdio: "ignore",
      },
    );
    await waitFor(() => web.hits.length === 1, 8000);
    child.kill("SIGKILL");
    await new Promise((resolve) => child.once("exit", resolve));
    const ttl = await redis.pttl("regular-call:lease:/api/killed");
    assert.ok(ttl > 0 && ttl <= 60_000, `lease ttl ${ttl}`);

    // Redis ends the lease by itself; shortened here so the test needn't wait a minute.
    await redis.pexpire("regular-call:lease:/api/killed", 300);
    const fast = await server(ok);
    await start(fast.url, [call("/api/killed")]);
    await waitFor(() => fast.hits.length >= 1, 5000);
    assert.equal(web.hits.length, 1);
    const runtime = open.at(-1);
    assert.equal(runtime.regular.worker.opts.maxStalledCount, 0);
  });

  test("close during a call ends the call and frees the address at once", async () => {
    let closedByClient = false;
    const web = await server(async (_req, res) => {
      res.on("close", () => {
        closedByClient = true;
      });
      await sleep(30_000);
    });
    const runtime = await start(web.url, [
      call("/api/long", EVERY_SECOND, 800),
    ]);
    await waitFor(() => web.hits.length === 1, 5000);
    const startedAt = Date.now();
    await runtime.close();
    open.pop();
    assert.ok(Date.now() - startedAt < 3000);
    assert.equal(await redis.exists("regular-call:lease:/api/long"), 0);
    await waitFor(() => closedByClient, 2000);
  });

  test("times missed while the worker was down lead to one call on return", async () => {
    const web = await server(ok);
    // Two times a few seconds apart, both missed; the next ones are a minute on.
    const a = nextSecondIn(2);
    const b = nextSecondIn(4);
    const second = (time) => (time.at / 1000) % 60;
    const calls = [call("/api/missed", `${second(a)},${second(b)} * * * * *`)];
    const first = await start(web.url, calls);
    await first.close();
    open.pop();
    await sleep(b.at + 1000 - Date.now());
    assert.equal(web.hits.length, 0);
    await start(web.url, calls);
    await sleep(2000);
    assert.equal(web.hits.length, 1);
  });

  test("web down at the due time and at catch-up: one successful call once it is up", async () => {
    const options = { retryEveryMs: 200, retryForMs: 20_000 };

    // Due time: web refuses connections when the time comes.
    const due = nextSecondIn(3);
    const first = await refusingPort();
    capture();
    await start(first.url, [call("/api/late", due.pattern)], { options });
    await sleep(due.at + 1000 - Date.now());
    const dueHits = await first.listen();
    await sleep(1500);
    assert.deepEqual(dueHits, ["/api/late"]);
    assert.match(captured.join(""), /\/api\/late status 200/);
    assert.doesNotMatch(captured.join(""), /failed/);
    await open.pop().close();
    await redis.flushall();

    // Catch-up: the time passed while the worker was down, and web is still
    // down when the worker comes back.
    const missed = nextSecondIn(3);
    const second = await refusingPort();
    const calls = [call("/api/caught-up", missed.pattern)];
    const before = await start(second.url, calls, { options });
    await before.close();
    open.pop();
    await sleep(missed.at + 1000 - Date.now());
    captured = [];
    await start(second.url, calls, { options });
    await sleep(1000);
    const catchUpHits = await second.listen();
    await sleep(1500);
    assert.deepEqual(catchUpHits, ["/api/caught-up"]);
    assert.match(captured.join(""), /\/api\/caught-up status 200/);
    assert.doesNotMatch(captured.join(""), /failed/);
  });

  // A free port that refuses connections until listen() opens it.
  async function refusingPort() {
    const probe = await server(ok);
    await closeServer(probe.srv);
    servers.pop();
    return {
      url: probe.url,
      async listen() {
        const hits = [];
        const web = http.createServer((req, res) => {
          hits.push(req.url);
          ok(req, res);
        });
        await new Promise((resolve) =>
          web.listen(probe.port, "127.0.0.1", resolve),
        );
        servers.push(web);
        return hits;
      },
    };
  }

  test("first start: nothing counts as missed", async () => {
    const web = await server(ok);
    const runtime = await start(web.url, [call("/api/new", "0 0 1 1 *")]);
    await sleep(800);
    assert.equal(web.hits.length, 0);
    const schedulers = await runtime.regular.queue.getJobSchedulers(0, -1);
    assert.equal(schedulers.length, 1);
    assert.ok(schedulers[0].next > Date.now());
  });

  test("a removed and a changed address leave no old repeating job", async () => {
    const web = await server(ok);
    const first = await start(web.url, [
      call("/api/keep", "0 0 1 1 *"),
      call("/api/gone", "0 0 1 1 *"),
      call("/api/changed", "0 0 1 1 *"),
    ]);
    await first.close();
    open.pop();
    const second = await start(web.url, [
      call("/api/keep", "0 0 1 1 *"),
      call("/api/changed", "30 4 * * *"),
    ]);
    const queue = second.regular.queue;
    const schedulers = await queue.getJobSchedulers(0, -1);
    assert.deepEqual(schedulers.map((s) => s.key).sort(), [
      "/api/changed",
      "/api/keep",
    ]);
    assert.equal(
      schedulers.find((s) => s.key === "/api/changed").pattern,
      "30 4 * * *",
    );
    const delayed = await queue.getDelayed();
    assert.equal(delayed.length, 2);
    assert.deepEqual(delayed.map((job) => job.data.path).sort(), [
      "/api/changed",
      "/api/keep",
    ]);
  });

  test("without CRON_SECRET: one clear line, no calls, and the queues work as before", async () => {
    const web = await server(ok);
    capture();
    await start(web.url, [call("/api/a")], {
      CRON_SECRET: "",
      WORKER_QUEUES: "forwarded",
    });
    const queue = new Queue("forwarded", { connection: redis });
    await queue.add("job", { path: "/api/forwarded", body: {} });
    await sleep(2500);
    await queue.close();
    assert.equal(
      captured.filter((line) => line.includes("CRON_SECRET is not set")).length,
      1,
    );
    assert.deepEqual(
      web.hits.map((hit) => `${hit.method} ${hit.path}`),
      ["POST /api/forwarded"],
    );
  });

  test("the switch off removes the repeating jobs, and on brings them back", async () => {
    const web = await server(ok);
    const calls = [call("/api/switch")];
    const on = await start(web.url, calls);
    await sleep(1500);
    assert.ok(web.hits.length >= 1);
    await on.close();
    open.pop();

    capture();
    const off = await start(web.url, calls, { REGULAR_CALLS_ENABLED: "FALSE" });
    const before = web.hits.length;
    await sleep(2200);
    assert.equal(web.hits.length, before);
    const queue = new Queue(REGULAR_CALLS_QUEUE, { connection: redis });
    assert.equal((await queue.getJobSchedulers(0, -1)).length, 0);
    assert.equal((await queue.getDelayed()).length, 0);
    await queue.close();
    await off.close();
    open.pop();

    await start(web.url, calls, { REGULAR_CALLS_ENABLED: "" });
    await sleep(2200);
    assert.ok(web.hits.length > before);
  });

  test("401, 500, a refused connection and the time limit are logged once and never show the secret or the answer", async () => {
    const web = await server(async (req, res) => {
      if (req.url === "/api/denied") res.writeHead(401).end("answer-text-401");
      else if (req.url === "/api/broken")
        res.writeHead(500).end("answer-text-500");
      else await sleep(5000);
    });
    capture();
    await start(web.url, [
      call("/api/denied", "*/3 * * * * *"),
      call("/api/broken", "*/3 * * * * *"),
      call("/api/limited", "*/3 * * * * *", 0.5),
    ]);
    await waitFor(
      () =>
        ["denied", "broken", "limited"].every((name) =>
          captured.join("").match(new RegExp(`failed /api/${name} `)),
        ),
      8000,
    );
    const log = captured.join("");
    assert.match(log, /failed \/api\/denied 401 in /);
    assert.match(log, /failed \/api\/broken 500 in /);
    assert.match(log, /failed \/api\/limited TimeLimit in /);
    assert.doesNotMatch(log, new RegExp(SECRET));
    assert.doesNotMatch(log, /answer-text/);
    // Nothing else is retried: one try per time.
    assert.equal(web.hits.filter((h) => h.path === "/api/denied").length, 1);
    assert.equal(web.hits.filter((h) => h.path === "/api/broken").length, 1);
    await open.pop().close();

    const dead = await server(ok);
    const port = dead.port;
    await closeServer(dead.srv);
    servers.pop();
    captured = [];
    await start(
      `http://127.0.0.1:${port}`,
      [call("/api/refused", "*/3 * * * * *")],
      {
        options: { retryEveryMs: 100, retryForMs: 600 },
      },
    );
    await waitFor(
      () => /failed \/api\/refused ECONNREFUSED/.test(captured.join("")),
      9000,
    );
    assert.doesNotMatch(captured.join(""), new RegExp(SECRET));
  });

  test("a lease deleted during the call comes back and is released after it", async () => {
    let release;
    const web = await server(
      (_req, res) =>
        new Promise((resolve) => (release = () => resolve(ok(_req, res)))),
    );
    capture();
    const runtime = await start(web.url, [call("/api/held", "0 0 1 1 *", 10)], {
      options: { renewEveryMs: 100 },
    });
    await runtime.regular.queue.add("/api/held", { path: "/api/held" });
    const key = "regular-call:lease:/api/held";
    await waitFor(() => web.hits.length === 1, 3000);
    await redis.del(key);
    await waitFor(
      () => /lease taken again \/api\/held/.test(captured.join("")),
      3000,
    );
    assert.ok((await redis.pttl(key)) > 0);
    release();
    await waitFor(() => /status 200/.test(captured.join("")), 3000);
    await waitFor(async () => (await redis.exists(key)) === 0, 3000);
  });

  test("a lease taken by another holder is left alone and reported once", async () => {
    let release;
    const web = await server(
      (_req, res) =>
        new Promise((resolve) => (release = () => resolve(ok(_req, res)))),
    );
    capture();
    const runtime = await start(web.url, [call("/api/held", "0 0 1 1 *", 10)], {
      options: { renewEveryMs: 100 },
    });
    await runtime.regular.queue.add("/api/held", { path: "/api/held" });
    const key = "regular-call:lease:/api/held";
    await waitFor(() => web.hits.length === 1, 3000);
    await redis.set(key, "someone-else");
    await sleep(600);
    assert.equal(await redis.get(key), "someone-else");
    release();
    await waitFor(() => /status 200/.test(captured.join("")), 3000);
    assert.equal(await redis.get(key), "someone-else");
    assert.equal(captured.join("").match(/lease lost \/api\/held/g).length, 1);
  });

  test("502 and 503 are retried under the same lease", async () => {
    const web = await server(async (req, res, n) => {
      if (n <= 2) res.writeHead(n === 1 ? 502 : 503).end();
      else ok(req, res);
    });
    capture();
    const runtime = await start(
      web.url,
      [call("/api/bad-gateway", "0 0 1 1 *")],
      {
        options: { retryEveryMs: 150, retryForMs: 5000 },
      },
    );
    await runtime.regular.queue.add("/api/bad-gateway", {
      path: "/api/bad-gateway",
    });
    await waitFor(() => /status 200/.test(captured.join("")), 5000);
    assert.ok(web.hits.length >= 3);
  });

  test("the old queue list never takes the repeating jobs left in Redis", async () => {
    assert.ok(
      !DEFAULT_QUEUES.some((queue) => queue.name === REGULAR_CALLS_QUEUE),
    );
    const web = await server(ok);
    const leftover = new Queue(REGULAR_CALLS_QUEUE, { connection: redis });
    await leftover.upsertJobScheduler(
      "/api/leftover",
      { pattern: EVERY_SECOND },
      { name: "/api/leftover", data: { path: "/api/leftover" } },
    );
    await leftover.close();
    await start(web.url, [], {
      REGULAR_CALLS_ENABLED: "false",
      WORKER_QUEUES: DEFAULT_QUEUES.map((queue) => queue.name).join(","),
    });
    await sleep(1500);
    assert.equal(web.hits.length, 0);
  });
});

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// A schedule that is due once a minute, at the whole second `seconds` from now.
function nextSecondIn(seconds) {
  const at = (Math.floor(Date.now() / 1000) + seconds) * 1000;
  return { at, pattern: `${(at / 1000) % 60} * * * * *` };
}

async function waitFor(condition, timeoutMs) {
  const until = Date.now() + timeoutMs;
  while (Date.now() < until) {
    if (await condition()) return;
    await sleep(50);
  }
  assert.fail("timed out waiting");
}

function closeServer(srv) {
  srv.closeAllConnections?.();
  return new Promise((resolve) => srv.close(resolve));
}

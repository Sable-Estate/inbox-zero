import { Queue, Worker } from "bullmq";
import IORedis from "ioredis";
import { getWorkerQueues } from "./queues.mjs";
import { runRegularCall } from "./regular-call-runner.mjs";
import { REGULAR_CALLS } from "./regular-calls.mjs";

export const REGULAR_CALLS_QUEUE = "regular-calls";
const KEPT_RECORDS = 50;

const INTERNAL_API_KEY_HEADER = "x-api-key";

export async function startWorkerRuntime({
  env = process.env,
  fetchImpl = fetch,
  regularCalls = REGULAR_CALLS,
  regularCallOptions = {},
} = {}) {
  const config = getWorkerConfig(env);
  const connection = new IORedis(config.redisUrl, {
    maxRetriesPerRequest: null,
  });

  const workers = getWorkerQueues(config.workerQueues).map(
    ({ name, concurrency }) =>
      new Worker(
        name,
        async (job) => {
          await forwardJob({
            path: job.data?.path,
            body: job.data?.body,
            headers: job.data?.headers,
            queueName: name,
            jobId: String(job.id),
            internalApiKey: config.internalApiKey,
            internalApiUrl: config.internalApiUrl,
            fetchImpl,
          });
        },
        {
          connection,
          concurrency,
        },
      ),
  );

  for (const worker of workers) {
    worker.on("ready", () => {
      log(
        `[worker] listening on queue "${worker.name}" with concurrency ${worker.opts.concurrency}`,
      );
    });

    worker.on("error", (error) => {
      logError(`[worker] queue "${worker.name}" error`, error);
    });

    worker.on("failed", (job, error) => {
      logError(
        `[worker] job failed on "${worker.name}"`,
        {
          jobId: job?.id,
          path: job?.data?.path,
        },
        error,
      );
    });
  }

  const regular = await startRegularCalls({
    config,
    connection,
    regularCalls,
    regularCallOptions,
  });

  log(
    `[worker] started with queues: ${workers.map((worker) => worker.name).join(", ")}`,
  );

  return {
    connection,
    workers,
    regular,
    async close() {
      await regular.close();
      await Promise.allSettled(workers.map((worker) => worker.close()));
      await connection.quit();
    },
  };
}

export async function forwardJob({
  path,
  body,
  headers,
  queueName,
  jobId,
  internalApiKey,
  internalApiUrl,
  fetchImpl = fetch,
}) {
  if (!path || typeof path !== "string") {
    throw new Error(`Queue job "${jobId}" on "${queueName}" is missing a path`);
  }

  const requestHeaders = new Headers(headers || {});
  requestHeaders.set("content-type", "application/json");
  requestHeaders.set(INTERNAL_API_KEY_HEADER, internalApiKey);

  const response = await fetchImpl(`${internalApiUrl}${path}`, {
    method: "POST",
    headers: requestHeaders,
    body: JSON.stringify(body ?? {}),
    signal: AbortSignal.timeout(300_000),
  });

  if (response.ok) return;

  const errorText = await response.text();
  throw new Error(
    `Worker forwarding failed with ${response.status} for ${path}: ${errorText.slice(0, 500)}`,
  );
}

async function startRegularCalls({
  config,
  connection,
  regularCalls,
  regularCallOptions,
}) {
  const noop = { worker: null, queue: null, close: async () => {} };

  if (!config.regularCallsEnabled) {
    const queue = new Queue(REGULAR_CALLS_QUEUE, { connection });
    await removeSchedulers(queue, new Set());
    await queue.close();
    log("[regular-calls] switched off by REGULAR_CALLS_ENABLED, no calls made");
    return noop;
  }

  if (!config.cronSecret) {
    log("[regular-calls] CRON_SECRET is not set, no regular calls are made");
    return noop;
  }

  const queue = new Queue(REGULAR_CALLS_QUEUE, {
    connection,
    defaultJobOptions: {
      attempts: 1,
      removeOnComplete: { count: KEPT_RECORDS },
      removeOnFail: { count: KEPT_RECORDS },
    },
  });
  await removeSchedulers(queue, new Set(regularCalls.map((call) => call.path)));
  // Upserting replaces the waiting job with one computed from now, which would
  // lose a time that came due while everything was down. Those get one call.
  const overdue = await getOverdueCalls(queue, regularCalls);
  for (const call of regularCalls) {
    await queue.upsertJobScheduler(
      call.path,
      { pattern: call.schedule, tz: "UTC" },
      { name: call.path, data: { path: call.path } },
    );
  }

  for (const { call, dueAt } of overdue) {
    await queue.add(
      call.path,
      { path: call.path },
      { jobId: `catch-up:${call.path}:${dueAt}` },
    );
  }

  const callsByPath = new Map(regularCalls.map((call) => [call.path, call]));
  const abort = new AbortController();
  const worker = new Worker(
    REGULAR_CALLS_QUEUE,
    async (job) => {
      const call = callsByPath.get(job.data?.path);
      if (!call) return;
      await runRegularCall({
        call,
        connection,
        internalApiUrl: config.internalApiUrl,
        cronSecret: config.cronSecret,
        signal: abort.signal,
        log,
        logError: (line) => process.stderr.write(line),
        ...regularCallOptions,
      });
    },
    {
      connection,
      concurrency: Math.max(regularCalls.length, 1),
      // A call whose worker died is never repeated by BullMQ; the next time does it.
      maxStalledCount: 0,
    },
  );
  worker.on("error", (error) => {
    logError("[regular-calls] queue error", error);
  });

  log(`[regular-calls] making ${regularCalls.length} regular calls`);

  return {
    worker,
    queue,
    async close() {
      abort.abort();
      await worker.close(true).catch(() => {});
      await queue.close();
    },
  };
}

async function getOverdueCalls(queue, regularCalls) {
  const schedulers = await queue.getJobSchedulers(0, -1);
  const now = Date.now();
  return regularCalls.flatMap((call) => {
    const existing = schedulers.find(
      (scheduler) => scheduler.key === call.path,
    );
    if (!existing || existing.pattern !== call.schedule) return [];
    return existing.next && existing.next <= now
      ? [{ call, dueAt: existing.next }]
      : [];
  });
}

async function removeSchedulers(queue, keep) {
  const schedulers = await queue.getJobSchedulers(0, -1);
  for (const scheduler of schedulers) {
    if (!keep.has(scheduler.key)) await queue.removeJobScheduler(scheduler.key);
  }
}

function getWorkerConfig(env) {
  const redisUrl = env.REDIS_URL;
  const internalApiKey = env.INTERNAL_API_KEY;
  const internalApiUrl = normalizeBaseUrl(
    env.INTERNAL_API_URL || env.NEXT_PUBLIC_BASE_URL,
  );

  if (!redisUrl) {
    throw new Error("REDIS_URL is required for the BullMQ worker");
  }

  if (!internalApiKey) {
    throw new Error("INTERNAL_API_KEY is required for the BullMQ worker");
  }

  if (!internalApiUrl) {
    throw new Error(
      "INTERNAL_API_URL or NEXT_PUBLIC_BASE_URL is required for the BullMQ worker",
    );
  }

  return {
    internalApiKey,
    internalApiUrl,
    redisUrl,
    workerQueues: env.WORKER_QUEUES,
    cronSecret: env.CRON_SECRET,
    regularCallsEnabled:
      env.REGULAR_CALLS_ENABLED?.trim().toLowerCase() !== "false",
  };
}

function normalizeBaseUrl(url) {
  if (!url) return "";
  return url.endsWith("/") ? url.slice(0, -1) : url;
}

function log(message, ...details) {
  process.stdout.write(formatLogLine(message, details));
}

function logError(message, ...details) {
  process.stderr.write(formatLogLine(message, details));
}

function formatLogLine(message, details) {
  const serializedDetails = details
    .filter((detail) => detail !== undefined)
    .map((detail) =>
      typeof detail === "string" ? detail : JSON.stringify(detail),
    );

  return serializedDetails.length > 0
    ? `${message} ${serializedDetails.join(" ")}\n`
    : `${message}\n`;
}

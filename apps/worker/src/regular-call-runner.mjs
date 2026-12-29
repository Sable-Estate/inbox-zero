import { randomUUID } from "node:crypto";
import http from "node:http";
import https from "node:https";

export const LEASE_SECONDS = 60;
const RENEW_EVERY_MS = 20_000;
const RETRY_EVERY_MS = 30_000;
const RETRY_FOR_MS = 600_000;
const ADDRESS_CONNECT_MS = 5000;

const RENEW_SCRIPT = `
local holder = redis.call("GET", KEYS[1])
if holder == ARGV[1] then
  redis.call("PEXPIRE", KEYS[1], ARGV[2])
  return 1
end
if not holder then
  redis.call("SET", KEYS[1], ARGV[1], "PX", ARGV[2])
  return 2
end
return 0
`;
const RELEASE_SCRIPT = `
if redis.call("GET", KEYS[1]) == ARGV[1] then
  return redis.call("DEL", KEYS[1])
end
return 0
`;

// One call at a time per address across all workers: a short Redis lease that
// is renewed while the call runs, so a killed worker frees it within a minute.
export async function runRegularCall({
  call,
  connection,
  internalApiUrl,
  cronSecret,
  signal,
  log,
  logError,
  retryEveryMs = RETRY_EVERY_MS,
  retryForMs = RETRY_FOR_MS,
  leaseSeconds = LEASE_SECONDS,
  renewEveryMs = RENEW_EVERY_MS,
}) {
  const key = `regular-call:lease:${call.path}`;
  const token = randomUUID();
  const leaseMs = leaseSeconds * 1000;

  const acquired = await connection.set(key, token, "PX", leaseMs, "NX");
  if (acquired !== "OK") {
    log(`[regular-calls] skipped ${call.path}: previous call still running`);
    return { skipped: true };
  }

  let renewing = false;
  let notRenewedReported = false;
  const reportNotRenewed = (cause) => {
    if (notRenewedReported) return;
    notRenewedReported = true;
    logError(`[regular-calls] lease not renewed ${call.path} ${cause}\n`);
  };
  const renewTimer = setInterval(() => {
    if (renewing) return reportNotRenewed("NoAnswer");
    renewing = true;
    connection
      .eval(RENEW_SCRIPT, 1, key, token, String(leaseMs))
      .then((reply) => {
        if (reply === 1) return;
        if (reply === 2) {
          log(`[regular-calls] lease taken again ${call.path}`);
        } else if (reply === 0) {
          clearInterval(renewTimer);
          logError(`[regular-calls] lease lost ${call.path}\n`);
        } else {
          reportNotRenewed("UnexpectedReply");
        }
      })
      .catch((error) => reportNotRenewed(error?.code ?? error?.name ?? "Error"))
      .finally(() => {
        renewing = false;
      });
  }, renewEveryMs);
  renewTimer.unref?.();

  const startedAt = Date.now();
  let outcome;
  try {
    outcome = await callWithRetries({
      call,
      internalApiUrl,
      cronSecret,
      signal,
      retryEveryMs,
      retryForMs,
    });
  } finally {
    clearInterval(renewTimer);
    await connection.eval(RELEASE_SCRIPT, 1, key, token).catch(() => {});
  }

  const seconds = ((Date.now() - startedAt) / 1000).toFixed(1);
  if (outcome.ok) {
    log(`[regular-calls] ${call.path} status ${outcome.status} in ${seconds}s`);
    return { skipped: false };
  }

  const result = outcome.status ?? outcome.error;
  logError(`[regular-calls] failed ${call.path} ${result} in ${seconds}s\n`);
  throw new Error(`Regular call ${call.path} failed: ${result}`);
}

async function callWithRetries({
  call,
  internalApiUrl,
  cronSecret,
  signal,
  retryEveryMs,
  retryForMs,
}) {
  const firstAttemptAt = Date.now();
  while (true) {
    const outcome = await requestOnce({
      url: `${internalApiUrl}${call.path}`,
      cronSecret,
      timeLimitMs: call.timeLimitSeconds * 1000,
      signal,
    });
    if (outcome.ok || !outcome.retryable) return outcome;
    if (Date.now() - firstAttemptAt + retryEveryMs > retryForMs) return outcome;
    await sleep(retryEveryMs, signal);
  }
}

// node:http has no 300-second wait for an answer (unlike the built-in fetch),
// and the answer's body is read and dropped, never logged.
function requestOnce({ url, cronSecret, timeLimitMs, signal }) {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve({ ok: false, error: "Aborted" });

    const target = new URL(url);
    const client = target.protocol === "https:" ? https : http;
    const timeoutSignal = AbortSignal.timeout(timeLimitMs);
    const combined = signal
      ? AbortSignal.any([signal, timeoutSignal])
      : timeoutSignal;

    const request = client.request(
      target,
      {
        method: "GET",
        headers: { authorization: `Bearer ${cronSecret}` },
        signal: combined,
        autoSelectFamilyAttemptTimeout: ADDRESS_CONNECT_MS,
      },
      (response) => {
        response.resume();
        response.on("error", () => {});
        response.on("end", () => {
          const status = response.statusCode ?? 0;
          resolve({
            ok: status >= 200 && status < 300,
            status,
            retryable: status === 502 || status === 503,
          });
        });
        response.on("aborted", () =>
          resolve({ ok: false, error: abortName(signal) }),
        );
      },
    );

    // Until the connection is ready the web app has received nothing, so a
    // failure before that point is safe to try again, whatever its code.
    let connected = false;
    request.on("socket", (socket) => {
      if (request.reusedSocket) {
        connected = true;
        return;
      }
      socket.once(
        target.protocol === "https:" ? "secureConnect" : "connect",
        () => {
          connected = true;
        },
      );
    });

    request.on("error", (error) => {
      if (signal?.aborted) return resolve({ ok: false, error: "Aborted" });
      if (combined.aborted) {
        return resolve({
          ok: false,
          error: "TimeLimit",
          retryable: !connected,
        });
      }
      resolve({
        ok: false,
        error: error.code ?? error.name ?? "Error",
        retryable: !connected,
      });
    });
    request.end();
  });
}

function abortName(signal) {
  return signal?.aborted ? "Aborted" : "TimeLimit";
}

function sleep(ms, signal) {
  return new Promise((resolve) => {
    const timer = setTimeout(done, ms);
    signal?.addEventListener("abort", done, { once: true });
    function done() {
      clearTimeout(timer);
      signal?.removeEventListener("abort", done);
      resolve();
    }
  });
}

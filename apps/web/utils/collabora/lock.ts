import { redis } from "@/utils/redis";

const LOCK_SECONDS = 30 * 60;

type LockResult = { ok: true } | { ok: false; current: string };

// Each change compares and writes in one step, so a lock that ran out and was
// taken by somebody else is never refreshed, released or swapped by mistake.
const REFRESH_SCRIPT = `-- op: wopi-lock-refresh
local current = redis.call("GET", KEYS[1])
if current == ARGV[1] then
  redis.call("SET", KEYS[1], ARGV[1], "EX", ARGV[2])
  return {1, ""}
end
return {0, current or ""}`;

const RELEASE_SCRIPT = `-- op: wopi-lock-release
local current = redis.call("GET", KEYS[1])
if current == ARGV[1] then
  redis.call("DEL", KEYS[1])
  return {1, ""}
end
return {0, current or ""}`;

const SWAP_SCRIPT = `-- op: wopi-lock-swap
local current = redis.call("GET", KEYS[1])
if current == ARGV[1] then
  redis.call("SET", KEYS[1], ARGV[2], "EX", ARGV[3])
  return {1, ""}
end
return {0, current or ""}`;

/** One lock per file, shared by everybody who has it open. */
export async function takeLock(
  ref: string,
  lock: string,
  seconds = LOCK_SECONDS,
): Promise<LockResult> {
  for (let attempt = 0; attempt < 3; attempt++) {
    const placed = await redis.set(key(ref), lock, {
      nx: true,
      ex: seconds,
    });
    if (placed !== null) return { ok: true };
    const result = await refreshLock(ref, lock, seconds);
    if (result.ok || result.current !== "") return result;
  }
  return { ok: false, current: "" };
}

export async function getLock(ref: string) {
  const value = await redis.get<string>(key(ref));
  return value === null || value === undefined ? null : String(value);
}

export function refreshLock(ref: string, lock: string, seconds = LOCK_SECONDS) {
  return run(REFRESH_SCRIPT, ref, [lock, String(seconds)]);
}

export function releaseLock(ref: string, lock: string) {
  return run(RELEASE_SCRIPT, ref, [lock]);
}

export function swapLock(ref: string, oldLock: string, newLock: string) {
  return run(SWAP_SCRIPT, ref, [oldLock, newLock, String(LOCK_SECONDS)]);
}

async function run(
  script: string,
  ref: string,
  args: string[],
): Promise<LockResult> {
  const [done, current] = await redis.eval<string[], [number, string]>(
    script,
    [key(ref)],
    args,
  );
  return done === 1 ? { ok: true } : { ok: false, current: current ?? "" };
}

function key(ref: string) {
  return `wopi-lock:${ref}`;
}

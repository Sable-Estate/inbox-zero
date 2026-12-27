import { redis } from "@/utils/redis";

const LOCK_SECONDS = 30 * 60;

type LockResult = { ok: true } | { ok: false; current: string };

/** One lock per file, shared by everybody who has it open. */
export async function takeLock(ref: string, lock: string): Promise<LockResult> {
  const placed = await redis.set(key(ref), lock, {
    nx: true,
    ex: LOCK_SECONDS,
  });
  if (placed !== null) return { ok: true };
  const current = await getLock(ref);
  if (current === lock) {
    await redis.set(key(ref), lock, { ex: LOCK_SECONDS });
    return { ok: true };
  }
  if (current === null) return takeLock(ref, lock);
  return { ok: false, current };
}

export async function getLock(ref: string) {
  const value = await redis.get<string>(key(ref));
  return value === null || value === undefined ? null : String(value);
}

export async function refreshLock(
  ref: string,
  lock: string,
): Promise<LockResult> {
  const current = await getLock(ref);
  if (current !== lock) return { ok: false, current: current ?? "" };
  await redis.set(key(ref), lock, { ex: LOCK_SECONDS });
  return { ok: true };
}

export async function releaseLock(
  ref: string,
  lock: string,
): Promise<LockResult> {
  const current = await getLock(ref);
  if (current !== lock) return { ok: false, current: current ?? "" };
  await redis.del(key(ref));
  return { ok: true };
}

export async function swapLock(
  ref: string,
  oldLock: string,
  newLock: string,
): Promise<LockResult> {
  const current = await getLock(ref);
  if (current !== oldLock) return { ok: false, current: current ?? "" };
  await redis.set(key(ref), newLock, { ex: LOCK_SECONDS });
  return { ok: true };
}

function key(ref: string) {
  return `wopi-lock:${ref}`;
}

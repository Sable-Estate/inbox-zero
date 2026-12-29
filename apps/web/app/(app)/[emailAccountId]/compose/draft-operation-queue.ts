const queues = new Map<string, Promise<unknown>>();
const tracked = new Map<string, Set<Promise<unknown>>>();

/**
 * Runs mailbox draft changes for one compose session one at a time. Gmail
 * replaces the whole message on every change, so a text save that overlapped
 * an attachment upload could write the draft back without the new file.
 * Keyed by session rather than component so a closed composer's uploads still
 * finish in order.
 */
export function enqueueDraftOperation<T>(
  key: string,
  operation: () => Promise<T>,
): Promise<T> {
  const previous = queues.get(key) ?? Promise.resolve();
  const next = previous.catch(() => undefined).then(operation);
  const tail = next.catch(() => undefined);
  queues.set(key, tail);
  tail.then(() => {
    if (queues.get(key) === tail) queues.delete(key);
  });
  return next;
}

/**
 * Registers concurrent compose attachment work (such as downloading a Raven
 * Drive file before queueing its mailbox upload) on the same session key so
 * Send waits for it just as it waits for device uploads.
 */
export function trackDraftOperation<T>(
  key: string,
  operation: () => Promise<T>,
): Promise<T> {
  let pending = tracked.get(key);
  if (!pending) {
    pending = new Set();
    tracked.set(key, pending);
  }
  let promise: Promise<T>;
  try {
    promise = operation();
  } catch (error) {
    promise = Promise.reject(error);
  }
  const settled = promise.catch(() => undefined);
  pending.add(settled);
  settled.finally(() => {
    pending.delete(settled);
    if (pending.size === 0 && tracked.get(key) === pending) {
      tracked.delete(key);
    }
  });
  return promise;
}

export async function waitForDraftOperations(key: string) {
  for (;;) {
    const sequential = queues.get(key);
    const pending = tracked.get(key);
    if (!sequential && (!pending || pending.size === 0)) return;
    await Promise.all([sequential, ...(pending ? Array.from(pending) : [])]);
  }
}

export function hasPendingDraftOperations(key: string) {
  return queues.has(key) || (tracked.get(key)?.size ?? 0) > 0;
}

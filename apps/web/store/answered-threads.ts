import { useSyncExternalStore } from "react";

// Mail answered in this browser tab, with the time of the answer, so lists
// built from an earlier read can drop it at once instead of asking the mailbox
// again, and show it again when the other person writes back.
let answered: ReadonlyMap<string, number> = new Map();
const listeners = new Set<() => void>();

export function markThreadAnswered(
  emailAccountId: string,
  threadId: string,
  answeredAt = Date.now(),
) {
  const key = `${emailAccountId}:${threadId}`;
  answered = new Map(answered).set(
    key,
    Math.max(answeredAt, answered.get(key) ?? 0),
  );
  notify();
}

/** The next person to use this tab must not inherit what the last one answered. */
export function clearAnsweredThreads() {
  answered = new Map();
  notify();
}

export function isAnsweredSince(
  answers: ReadonlyMap<string, number>,
  key: string,
  newestIncomingAt: number,
) {
  const answeredAt = answers.get(key);
  return answeredAt !== undefined && newestIncomingAt <= answeredAt;
}

export function getAnsweredThreads() {
  return answered;
}

export function useAnsweredThreads() {
  return useSyncExternalStore(
    subscribe,
    getAnsweredThreads,
    getAnsweredThreads,
  );
}

function notify() {
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

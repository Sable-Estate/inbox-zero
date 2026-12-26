import { useSyncExternalStore } from "react";

// Mail answered in this browser tab, so lists built from an earlier read can
// drop it at once instead of asking the mailbox again.
let answered: ReadonlySet<string> = new Set();
const listeners = new Set<() => void>();

export function markThreadAnswered(emailAccountId: string, threadId: string) {
  answered = new Set(answered).add(`${emailAccountId}:${threadId}`);
  for (const listener of listeners) listener();
}

export function useAnsweredThreads() {
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function getSnapshot() {
  return answered;
}

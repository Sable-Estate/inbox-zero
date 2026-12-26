import { useSyncExternalStore } from "react";

// Mail answered in this browser tab, so lists built from an earlier read can
// drop it at once instead of asking the mailbox again. A mark holds the newest
// incoming time the list knew when the answer was sent (a time the provider
// gave), so it shows the thread again when the other person writes back, and
// no clock of this device is ever compared with a provider's.
type Mark = { incomingAt: number } | { atRead: number };

type AnsweredState = {
  marks: ReadonlyMap<string, Mark>;
  /** How many different reads of the lists have been noted. */
  reads: number;
};

const EMPTY: AnsweredState = { marks: new Map(), reads: 0 };
// Newest incoming time of each thread as of the latest read of the lists. Only
// answers look at it, so a read that changes nothing else shows needs no render.
let known = new Map<string, number>();
let state = EMPTY;
const noted = new WeakSet<object>();
const listeners = new Set<() => void>();

export function noteThreadsRead(
  source: object,
  threads: { key: string; newestIncomingAt: number }[],
) {
  for (const { key, newestIncomingAt } of threads)
    known.set(key, newestIncomingAt);
  if (noted.has(source)) return;
  noted.add(source);
  state = { ...state, reads: state.reads + 1 };
  notify();
}

/**
 * Without a known incoming time the thread stays hidden only until the lists
 * are read again.
 */
export function markThreadAnswered(emailAccountId: string, threadId: string) {
  const key = `${emailAccountId}:${threadId}`;
  const incomingAt = known.get(key);
  const previous = state.marks.get(key);
  const mark: Mark =
    incomingAt === undefined
      ? { atRead: state.reads }
      : {
          incomingAt: Math.max(
            incomingAt,
            previous && "incomingAt" in previous ? previous.incomingAt : 0,
          ),
        };
  state = { ...state, marks: new Map(state.marks).set(key, mark) };
  notify();
}

export function unmarkThreadAnswered(emailAccountId: string, threadId: string) {
  const marks = new Map(state.marks);
  if (!marks.delete(`${emailAccountId}:${threadId}`)) return;
  state = { ...state, marks };
  notify();
}

/** The next person to use this tab must not inherit what the last one answered. */
export function clearAnsweredThreads() {
  state = EMPTY;
  known = new Map();
  notify();
}

export function isAnsweredSince(
  answers: AnsweredState,
  key: string,
  newestIncomingAt: number,
) {
  const mark = answers.marks.get(key);
  if (!mark) return false;
  return "incomingAt" in mark
    ? newestIncomingAt <= mark.incomingAt
    : mark.atRead === answers.reads;
}

export function getAnsweredThreads() {
  return state;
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

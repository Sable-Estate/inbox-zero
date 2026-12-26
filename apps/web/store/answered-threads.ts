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
  /**
   * Threads the person wrote on, by the number of the read of "Waiting on
   * others" they were hidden at: the next read sees their own newer mail.
   */
  waitingMarks: ReadonlyMap<string, number>;
  waitingReads: number;
  /** Answers handed to the scheduler, which can still fail after the mark. */
  scheduledAnswers: ReadonlyMap<string, { id: string; since: number }>;
  /** The queued send that set a mark, so an older send's end cannot remove a newer mark. */
  markOwners: ReadonlyMap<string, string>;
};

const EMPTY: AnsweredState = {
  marks: new Map(),
  reads: 0,
  waitingMarks: new Map(),
  waitingReads: 0,
  scheduledAnswers: new Map(),
  markOwners: new Map(),
};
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

export function noteWaitingRead(source: object) {
  if (noted.has(source)) return;
  noted.add(source);
  state = { ...state, waitingReads: state.waitingReads + 1 };
  notify();
}

/**
 * A list made from a read of one mailbox is not a new read of the list: it
 * must not end what was hidden from the other mailboxes.
 */
export function ignoreWaitingRead(source: object) {
  noted.add(source);
}

/** Hides a row of "Waiting on others" until that list is read again. */
export function hideWaitingThread(emailAccountId: string, threadId: string) {
  state = {
    ...state,
    waitingMarks: new Map(state.waitingMarks).set(
      `${emailAccountId}:${threadId}`,
      state.waitingReads,
    ),
  };
  notify();
}

export function showWaitingThread(emailAccountId: string, threadId: string) {
  const waitingMarks = new Map(state.waitingMarks);
  if (!waitingMarks.delete(`${emailAccountId}:${threadId}`)) return;
  state = { ...state, waitingMarks };
  notify();
}

export function isWaitingHidden(answers: AnsweredState, key: string) {
  return answers.waitingMarks.get(key) === answers.waitingReads;
}

/**
 * Without a known incoming time the thread stays hidden only until the lists
 * are read again.
 */
export function markThreadAnswered(
  emailAccountId: string,
  threadId: string,
  options?: { scheduledEmailId?: string; ownerId?: string },
) {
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
  state = {
    ...state,
    marks: new Map(state.marks).set(key, mark),
    markOwners: withOwner(state.markOwners, key, options?.ownerId),
    waitingMarks: new Map(state.waitingMarks).set(key, state.waitingReads),
    scheduledAnswers: options?.scheduledEmailId
      ? new Map(state.scheduledAnswers).set(key, {
          id: options.scheduledEmailId,
          since: Date.now(),
        })
      : state.scheduledAnswers,
  };
  notify();
}

/** With an owner, the mark goes only if that send still owns it. */
export function unmarkThreadAnswered(
  emailAccountId: string,
  threadId: string,
  ownerId?: string,
) {
  const key = `${emailAccountId}:${threadId}`;
  if (ownerId !== undefined && state.markOwners.get(key) !== ownerId) return;
  const marks = new Map(state.marks);
  const waitingMarks = new Map(state.waitingMarks);
  const scheduledAnswers = new Map(state.scheduledAnswers);
  scheduledAnswers.delete(key);
  const markOwners = withOwner(state.markOwners, key, undefined);
  const had = marks.delete(key);
  if (!waitingMarks.delete(key) && !had) return;
  state = { ...state, marks, waitingMarks, scheduledAnswers, markOwners };
  notify();
}

/** The scheduled send is no longer pending, so nothing is left to watch. */
export function forgetScheduledAnswer(key: string) {
  if (!state.scheduledAnswers.has(key)) return;
  const scheduledAnswers = new Map(state.scheduledAnswers);
  scheduledAnswers.delete(key);
  state = { ...state, scheduledAnswers };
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

function withOwner(
  owners: ReadonlyMap<string, string>,
  key: string,
  ownerId: string | undefined,
) {
  const next = new Map(owners);
  if (ownerId === undefined) next.delete(key);
  else next.set(key, ownerId);
  return next;
}

function notify() {
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

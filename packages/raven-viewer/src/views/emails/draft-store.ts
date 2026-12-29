import { callData } from "../../api";
import type { Host } from "../../host";
import type { ComposeSeed } from "./compose-seed";

const KEY = "raven-viewer.drafts.v3";
const OLD_KEY = "raven-viewer.drafts.v2";
const KEEP_MS = 7 * 24 * 60 * 60 * 1000;

/** What one press of Send left behind, so a new view of the same draft cannot send it a second time. */
export type SendAttempt = {
  mutationId: string;
  signature: string;
  /** The mail exactly as that press sent it; a check of the send asks about this, whatever the fields say now. */
  mail: Pick<
    ComposeSeed,
    | "emailAccountId"
    | "to"
    | "cc"
    | "subject"
    | "body"
    | "replyToMessageId"
    | "draftId"
  >;
  confirmationId: string | null;
  unclear: boolean;
  message?: string;
};

type Finished = "sent" | "discarded";

type Kept = {
  drafts: Record<string, { seed: ComposeSeed; at: number }>;
  attempts: Record<string, { attempt: SendAttempt; at: number }>;
  finished: Record<string, { how: Finished; at: number }>;
  last: string | null;
};

// Where the page's storage is closed (a host's frame can do that) the copy in
// memory stands in for it; the mailbox holds the saved draft either way.
let fallback: Kept | null = null;
const listeners = new Set<() => void>();

function empty(): Kept {
  return { drafts: {}, attempts: {}, finished: {}, last: null };
}

/** Every call reads again, so what another view stored is never lost. */
function read(now = Date.now()): Kept {
  // A write the storage refused is kept in memory until one succeeds.
  if (fallback) return expire(fallback, now);
  let kept: Kept;
  try {
    const raw = window.localStorage.getItem(KEY);
    kept = raw ? { ...empty(), ...(JSON.parse(raw) as Kept) } : empty();
  } catch {
    return expire(empty(), now);
  }
  const fresh = expire(kept, now);
  if (countOf(fresh) !== countOf(kept)) write(fresh);
  return fresh;
}

function countOf(kept: Kept) {
  return (
    Object.keys(kept.drafts).length +
    Object.keys(kept.attempts).length +
    Object.keys(kept.finished).length
  );
}

function write(next: Kept) {
  try {
    window.localStorage.setItem(KEY, JSON.stringify(next));
    window.localStorage.removeItem(OLD_KEY);
    fallback = null;
  } catch {
    fallback = next;
  }
  for (const listener of listeners) listener();
}

function expire(kept: Kept, now: number): Kept {
  const fresh = <T extends { at: number }>(table: Record<string, T>) =>
    Object.fromEntries(
      Object.entries(table).filter(([, entry]) => now - entry.at < KEEP_MS),
    );
  const drafts = fresh(kept.drafts);
  return {
    drafts,
    attempts: fresh(kept.attempts),
    finished: fresh(kept.finished),
    last: kept.last && drafts[kept.last] ? kept.last : null,
  };
}

/** Calls the listener when this view or another one changed the drafts. */
export function followDrafts(listener: () => void) {
  listeners.add(listener);
  const onStorage = (event: StorageEvent) => {
    if (event.key === KEY || event.key === null) listener();
  };
  window.addEventListener("storage", onStorage);
  return () => {
    listeners.delete(listener);
    window.removeEventListener("storage", onStorage);
  };
}

/** The draft kept last that still has something written in it. */
export function loadDraft(): ComposeSeed | null {
  const kept = read();
  const entry = kept.last ? kept.drafts[kept.last] : undefined;
  return entry && hasContent(entry.seed) ? entry.seed : null;
}

export function loadKeptDraft(key: string): ComposeSeed | null {
  return read().drafts[key]?.seed ?? null;
}

/** A new draft of a key that ended before starts clean. */
export function reopenDraft(key: string) {
  const kept = read();
  if (!kept.finished[key]) return;
  const { [key]: _ended, ...finished } = kept.finished;
  write({ ...kept, finished });
}

/** How a draft ended in some view, if it did. */
export function loadFinished(key: string): Finished | null {
  return read().finished[key]?.how ?? null;
}

/** Writes one draft; a draft that is Sent or Discarded is not written again. */
export function keepDraft(seed: ComposeSeed, now = Date.now()) {
  const kept = read(now);
  if (kept.finished[seed.key]) return;
  const stored = kept.drafts[seed.key]?.seed;
  write({
    ...kept,
    drafts: {
      ...kept.drafts,
      [seed.key]: {
        seed: { ...seed, draftId: seed.draftId ?? stored?.draftId },
        at: now,
      },
    },
    last: seed.key,
  });
}

/** Sent and Discard both end the draft; the mark tells other views. */
export function finishDraft(key: string, how: Finished, now = Date.now()) {
  const kept = read(now);
  const { [key]: _draft, ...drafts } = kept.drafts;
  const { [key]: _attempt, ...attempts } = kept.attempts;
  const remaining = Object.keys(drafts).filter((name) =>
    hasContent(drafts[name].seed),
  );
  write({
    drafts,
    attempts,
    finished: { ...kept.finished, [key]: { how, at: now } },
    last: kept.last === key ? (remaining.at(-1) ?? null) : kept.last,
  });
}

export function loadAttempt(key: string): SendAttempt | null {
  return read().attempts[key]?.attempt ?? null;
}

/**
 * The attempt of this draft that is not settled yet, or the new one made by
 * `make`. An unsettled attempt is never replaced, so one mail keeps one
 * mutationId however many views press Send.
 */
export function claimAttempt(
  key: string,
  make: () => SendAttempt,
  now = Date.now(),
): SendAttempt {
  const kept = read(now);
  const existing = kept.attempts[key]?.attempt;
  if (existing) return existing;
  const attempt = make();
  write({
    ...kept,
    attempts: { ...kept.attempts, [key]: { attempt, at: now } },
  });
  return attempt;
}

/**
 * Records how an attempt stands. A view whose send is still going keeps its
 * attempt stored even when another view settled it meanwhile.
 */
export function updateAttempt(
  key: string,
  made: SendAttempt,
  patch: Partial<SendAttempt>,
  now = Date.now(),
) {
  const kept = read(now);
  const entry = kept.attempts[key];
  if (entry && entry.attempt.mutationId !== made.mutationId) return;
  write({
    ...kept,
    attempts: {
      ...kept.attempts,
      [key]: { attempt: { ...(entry?.attempt ?? made), ...patch }, at: now },
    },
  });
}

/** A send the server said was not made settles the attempt. */
export function settleAttempt(key: string, mutationId: string) {
  const kept = read();
  if (kept.attempts[key]?.attempt.mutationId !== mutationId) return;
  const { [key]: _gone, ...attempts } = kept.attempts;
  write({ ...kept, attempts });
}

export function hasContent(seed: ComposeSeed) {
  return Boolean(seed.to.trim() || seed.subject.trim() || seed.body.trim());
}

/** Removes the draft the viewer saved in the mailbox; one that cannot be removed stays in Drafts. */
export async function removeMailboxDraft(
  host: Host,
  seed: Pick<ComposeSeed, "emailAccountId" | "draftId">,
) {
  if (!seed.draftId) return;
  try {
    await callData(host, "delete_draft", {
      emailAccountId: seed.emailAccountId,
      draftId: seed.draftId,
    });
  } catch {
    // The mailbox's Drafts keeps it, where the person can remove it.
  }
}

import type { ComposeSeed } from "./compose-seed";

const KEY = "raven-viewer.drafts.v2";

/** What one press of Send left behind, so a new view of the same draft cannot send it a second time. */
export type SendAttempt = {
  mutationId: string;
  signature: string;
  confirmationId: string | null;
  unclear: boolean;
  message?: string;
};

type Kept = {
  drafts: Record<string, ComposeSeed>;
  attempts: Record<string, SendAttempt>;
  last: string | null;
};

// Drafts are kept here while the view is open and in the page's storage where
// a host allows it; the mailbox holds the saved copy.
let memory: Kept | null = null;

function read(): Kept {
  if (memory) return memory;
  try {
    const raw = window.localStorage.getItem(KEY);
    memory = raw
      ? (JSON.parse(raw) as Kept)
      : { drafts: {}, attempts: {}, last: null };
  } catch {
    memory = { drafts: {}, attempts: {}, last: null };
  }
  return memory;
}

function write(next: Kept) {
  memory = next;
  try {
    window.localStorage.setItem(KEY, JSON.stringify(next));
  } catch {
    // Storage can be closed in a host's frame; the mailbox draft remains.
  }
}

/** The draft kept last that still has something written in it. */
export function loadDraft(): ComposeSeed | null {
  const kept = read();
  const seed = kept.last ? kept.drafts[kept.last] : undefined;
  return seed && hasContent(seed) ? seed : null;
}

export function keepDraft(seed: ComposeSeed) {
  const kept = read();
  write({
    ...kept,
    drafts: { ...kept.drafts, [seed.key]: seed },
    last: seed.key,
  });
}

export function forgetDraft(key: string) {
  const kept = read();
  const without = <T>(table: Record<string, T>) =>
    Object.fromEntries(Object.entries(table).filter(([name]) => name !== key));
  const drafts = without(kept.drafts);
  const attempts = without(kept.attempts);
  const remaining = Object.keys(drafts).filter((name) =>
    hasContent(drafts[name]),
  );
  write({
    drafts,
    attempts,
    last: kept.last === key ? (remaining.at(-1) ?? null) : kept.last,
  });
}

export function loadAttempt(key: string): SendAttempt | null {
  return read().attempts[key] ?? null;
}

export function keepAttempt(key: string, attempt: SendAttempt) {
  const kept = read();
  write({ ...kept, attempts: { ...kept.attempts, [key]: attempt } });
}

export function forgetAttempt(key: string) {
  const kept = read();
  write({
    ...kept,
    attempts: Object.fromEntries(
      Object.entries(kept.attempts).filter(([name]) => name !== key),
    ),
  });
}

export function hasContent(seed: ComposeSeed) {
  return Boolean(seed.to.trim() || seed.subject.trim() || seed.body.trim());
}

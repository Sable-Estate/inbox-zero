import type { ComposeSeed } from "./compose-seed";

const KEY = "raven-viewer.draft.v1";
let memory: ComposeSeed | null = null;

// The draft is kept here while the view is open and in the page's storage
// where a host allows it; the mailbox holds the saved copy.
export function loadDraft(): ComposeSeed | null {
  if (memory) return memory;
  try {
    const raw = window.localStorage.getItem(KEY);
    memory = raw ? (JSON.parse(raw) as ComposeSeed) : null;
  } catch {
    memory = null;
  }
  return memory;
}

export function keepDraft(seed: ComposeSeed) {
  memory = seed;
  try {
    window.localStorage.setItem(KEY, JSON.stringify(seed));
  } catch {
    // Storage can be closed in a host's frame; the mailbox draft remains.
  }
}

export function forgetDraft() {
  memory = null;
  try {
    window.localStorage.removeItem(KEY);
  } catch {
    // Nothing was stored.
  }
}

export function hasContent(seed: ComposeSeed) {
  return Boolean(seed.to.trim() || seed.subject.trim() || seed.body.trim());
}

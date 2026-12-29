export type UndoAction = {
  label: string;
  revert: () => Promise<void> | void;
};

export type UndoState = {
  label: string;
  busy: boolean;
  /** The last try to take the action back did not work; the offer stays. */
  failed: boolean;
} | null;

/**
 * Holds the one action that can still be taken back. A new action replaces
 * the earlier one; the offer ends after `windowMs`.
 */
export function createUndo(windowMs = 8000, now: () => number = Date.now) {
  let current: (UndoAction & { until: number }) | null = null;
  let busy = false;
  let failed = false;
  const listeners = new Set<() => void>();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const emit = () => {
    for (const listener of listeners) listener();
  };
  const clear = () => {
    current = null;
    busy = false;
    failed = false;
    if (timer) clearTimeout(timer);
    emit();
  };
  // The offer ends with its window, but never while its action is being taken back.
  const expire = () => {
    if (!busy) clear();
  };
  return {
    offer(action: UndoAction) {
      if (timer) clearTimeout(timer);
      current = { ...action, until: now() + windowMs };
      busy = false;
      failed = false;
      timer = setTimeout(expire, windowMs);
      emit();
    },
    async undo() {
      const action = current;
      if (!action || busy || now() > action.until) return false;
      busy = true;
      failed = false;
      emit();
      try {
        await action.revert();
      } catch {
        // A newer action has its own offer by now; this one's end is not its.
        if (current === action) {
          busy = false;
          failed = true;
          if (timer) clearTimeout(timer);
          timer = setTimeout(expire, windowMs);
          emit();
        }
        return false;
      }
      if (current === action) clear();
      return true;
    },
    dismiss: clear,
    state(): UndoState {
      return current ? { label: current.label, busy, failed } : null;
    },
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}

export type Undo = ReturnType<typeof createUndo>;

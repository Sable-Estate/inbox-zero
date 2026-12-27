export type UndoAction = {
  label: string;
  revert: () => Promise<void> | void;
};

export type UndoState = { label: string; busy: boolean } | null;

/**
 * Holds the one action that can still be taken back. A new action replaces
 * the earlier one; the offer ends after `windowMs`.
 */
export function createUndo(windowMs = 8000, now: () => number = Date.now) {
  let current: (UndoAction & { until: number }) | null = null;
  let busy = false;
  const listeners = new Set<() => void>();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const emit = () => {
    for (const listener of listeners) listener();
  };
  const clear = () => {
    current = null;
    busy = false;
    if (timer) clearTimeout(timer);
    emit();
  };
  return {
    offer(action: UndoAction) {
      if (timer) clearTimeout(timer);
      current = { ...action, until: now() + windowMs };
      busy = false;
      timer = setTimeout(clear, windowMs);
      emit();
    },
    async undo() {
      const action = current;
      if (!action || busy || now() > action.until) return false;
      busy = true;
      emit();
      try {
        await action.revert();
      } finally {
        clear();
      }
      return true;
    },
    dismiss: clear,
    state(): UndoState {
      return current ? { label: current.label, busy } : null;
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

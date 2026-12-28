import { vi } from "vitest";

type LateCall = { stack: string; test: number };

/**
 * Tracks every setTimeout made while a test runs, with the stack where it was
 * set. Callbacks that run after the end of the test that set them are recorded.
 */
export function createPendingTimers() {
  const realSet = globalThis.setTimeout;
  const realClear = globalThis.clearTimeout;
  const pending = new Map<number, string>();
  const late: LateCall[] = [];
  let test = 0;
  let spies: { mockRestore: () => void }[] = [];

  function startTest() {
    // Timers set after the last test's cleanup must not run into this one.
    clearAll();
    stop();
    test++;
    spies = [
      vi.spyOn(globalThis, "setTimeout").mockImplementation(((
        callback: (...callbackArgs: unknown[]) => void,
        ms?: number,
        ...args: unknown[]
      ) => {
        const stack = new Error("timer set here").stack ?? "";
        const setIn = test;
        const id = realSet(
          () => {
            pending.delete(id);
            if (setIn !== test) late.push({ stack, test: setIn });
            callback(...args);
          },
          ms,
          ...args,
        ) as unknown as number;
        pending.set(id, stack);
        return id as unknown as ReturnType<typeof setTimeout>;
      }) as typeof setTimeout),
      vi.spyOn(globalThis, "clearTimeout").mockImplementation(((
        id?: number,
      ) => {
        if (id !== undefined) pending.delete(id);
        realClear(id);
      }) as typeof clearTimeout),
    ];
  }

  function endTest() {
    test++;
  }

  function clearAll() {
    for (const id of pending.keys()) realClear(id);
    pending.clear();
  }

  function stop() {
    for (const spy of spies) spy.mockRestore();
    spies = [];
  }

  function stacks() {
    return [
      ...[...pending.values()].map((stack) => `pending:\n${stack}`),
      ...late.map((call) => `late (set in test ${call.test}):\n${call.stack}`),
    ].join("\n\n");
  }

  /** Waits on a timer the tracking does not see, so late callbacks can show. */
  function settle(ms: number) {
    return new Promise<void>((resolve) => realSet(resolve, ms));
  }

  /**
   * After the last test of a file: waits for the timers still recorded, and
   * fails, naming them with their stacks, if any of them ran after its test
   * ended or is still waiting after `timeout` ms.
   */
  async function checkAfterLastTest({ timeout = 5000 } = {}) {
    try {
      endTest();
      const deadline = performance.now() + timeout;
      while (pending.size > 0 && performance.now() < deadline) await settle(20);
      const left = stacks();
      if (left) throw new Error(`Timers left behind by a test:\n\n${left}`);
    } finally {
      clearAll();
      stop();
    }
  }

  return {
    startTest,
    endTest,
    clearAll,
    stop,
    stacks,
    settle,
    checkAfterLastTest,
    get size() {
      return pending.size;
    },
    get lateCalls() {
      return late.length;
    },
  };
}

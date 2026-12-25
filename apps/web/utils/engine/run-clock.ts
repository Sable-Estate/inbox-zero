const RUN_BUDGET_MS = 240 * 1000;

// The time of one cron run: `now` plus what has really passed since it began.
// A run that has used its budget stops and leaves the rest for the next one.
export type RunClock = { now(): Date; expired(): boolean };

export function createRunClock(
  start: Date,
  elapsedMs: () => number = realElapsed(),
  budgetMs = RUN_BUDGET_MS,
): RunClock {
  return {
    now: () => new Date(start.getTime() + elapsedMs()),
    expired: () => elapsedMs() >= budgetMs,
  };
}

function realElapsed() {
  const began = Date.now();
  return () => Date.now() - began;
}

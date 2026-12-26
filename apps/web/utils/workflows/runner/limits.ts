// Per person, per 24 hours. Far above normal use; there is no setting for them.
export const RUNS_PER_DAY = 200;
export const LETTERS_PER_DAY = 100;
export const MODEL_CALLS_PER_DAY = 500;
export const ITEMS_PER_FIND = 20;

export const PEOPLE_AT_ONCE = 5;
export const RUNS_AT_ONCE = 5;
export const RUN_BUDGET_MS = 200 * 1000;
export const LEASE_MS = 6 * 60 * 1000;

const MINUTE_MS = 60 * 1000;
export const RETRY_WAITS_MS = [5 * MINUTE_MS, 15 * MINUTE_MS, 60 * MINUTE_MS];
export const FINISHED_KEPT_MS = 7 * 24 * 60 * MINUTE_MS;
export const LOOK_BACK_MS = 24 * 60 * MINUTE_MS;
export const ANSWERED_WITHIN_MS = 24 * 60 * MINUTE_MS;
// Just after the 10 seconds of undo.
export const AFTER_UNDO_MS = 2000;

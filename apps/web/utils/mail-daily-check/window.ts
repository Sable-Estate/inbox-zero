const MINUTE_MS = 60 * 1000;
const HOUR_MS = 60 * MINUTE_MS;

/**
 * Normal work must be able to finish first: the message lock lasts 5 minutes
 * and a message is tried again after 6.
 */
export const WINDOW_END_AGO_MS = 30 * MINUTE_MS;

/**
 * Two daily windows overlap by 15 minutes, because the next Docker round
 * starts 24 hours after the last one ended and a run may last 5 minutes. Mail
 * in the overlap is counted on both days. The start plus a full run stays
 * inside the 25 hours a done mark lives.
 */
export const WINDOW_START_AGO_MS = 24 * HOUR_MS + 45 * MINUTE_MS;

/**
 * Docker Compose runs scheduled-actions every 15 minutes and a lease lasts 5,
 * so 30 covers a lease plus a full round.
 */
export const OVERDUE_AFTER_MS = 30 * MINUTE_MS;

/**
 * 30 seconds after the run budget (240) for calls that are under way, and 30
 * before `maxDuration` (300) for the log and the report.
 */
export const WAIT_FOR_MAILBOXES_MS = 270 * 1000;

export const MIGRATION_NAME = "20261227120000_mail_daily_check";

export type CheckWindow = { from: Date; to: Date };

export function getWindow(now: Date): CheckWindow {
  return {
    from: new Date(now.getTime() - WINDOW_START_AGO_MS),
    to: new Date(now.getTime() - WINDOW_END_AGO_MS),
  };
}

export function isInWindow(date: Date | null | undefined, window: CheckWindow) {
  return !!date && date >= window.from && date <= window.to;
}

export function latest(...dates: (Date | null | undefined)[]) {
  return dates.reduce<Date | null>(
    (best, date) => (date && (!best || date > best) ? date : best),
    null,
  ) as Date;
}

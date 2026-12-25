export const MESSAGE_CONTENT_RETENTION_MONTHS = 12;
export const RECENTLY_OPENED_RETENTION_DAYS = 7;
export const CONTENT_RETENTION_CLOCK_MARGIN_DAYS = 7;
export const ONE_DAY_MS = 24 * 60 * 60 * 1000;
export const RECENTLY_OPENED_RETENTION_MS =
  RECENTLY_OPENED_RETENTION_DAYS * ONE_DAY_MS;
export const CONTENT_RETENTION_CLOCK_MARGIN_MS =
  CONTENT_RETENTION_CLOCK_MARGIN_DAYS * ONE_DAY_MS;
export const EXPIRED_CONTENT_BATCH_SIZE = 100;

export function subtractUtcMonths(nowMs: number, months: number): number {
  const date = new Date(nowMs);
  const totalMonths = date.getUTCFullYear() * 12 + date.getUTCMonth() - months;
  const targetYear = Math.floor(totalMonths / 12);
  const targetMonth = totalMonths - targetYear * 12;
  const targetDay = Math.min(
    date.getUTCDate(),
    lastDayOfUtcMonth(targetYear, targetMonth),
  );
  const result = new Date(0);
  result.setUTCFullYear(targetYear, targetMonth, targetDay);
  result.setUTCHours(
    date.getUTCHours(),
    date.getUTCMinutes(),
    date.getUTCSeconds(),
    date.getUTCMilliseconds(),
  );
  return result.getTime();
}

export function messageContentRetentionCutoffMs(nowMs: number): number {
  return subtractUtcMonths(nowMs, MESSAGE_CONTENT_RETENTION_MONTHS);
}

export function recentlyOpenedRetentionCutoffMs(nowMs: number): number {
  return nowMs - RECENTLY_OPENED_RETENTION_MS;
}

export function effectiveContentRetentionNowMs(
  clockNowMs: number,
  newestReceivedAtMs: number | null,
): number | null {
  if (newestReceivedAtMs === null) return null;
  return Math.min(
    clockNowMs,
    newestReceivedAtMs + CONTENT_RETENTION_CLOCK_MARGIN_MS,
  );
}

function lastDayOfUtcMonth(year: number, month: number): number {
  const date = new Date(0);
  date.setUTCFullYear(year, month + 1, 0);
  return date.getUTCDate();
}

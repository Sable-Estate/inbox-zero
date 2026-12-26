import type { MeetingRow } from "@/utils/today/meetings";

const DAY_MS = 86_400_000;
export const COMING_UP_DAYS = 7;
export const COMING_UP_ROWS = 2;

export type MeetingView = MeetingRow & { isNow: boolean };

/** The person's own day, from the device clock: local midnight to local midnight. */
export function getDayWindow(now: Date) {
  const dayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const dayEnd = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1);
  const windowEnd = new Date(
    now.getFullYear(),
    now.getMonth(),
    now.getDate() + COMING_UP_DAYS,
  );
  return { dayStart, dayEnd, windowEnd };
}

export function splitMeetings(events: MeetingRow[], now: Date) {
  const { dayStart, dayEnd, windowEnd } = getDayWindow(now);
  const todayDate = toLocalDate(dayStart);
  const windowEndDate = toLocalDate(windowEnd);
  const today: MeetingView[] = [];
  const comingUp: MeetingView[] = [];

  for (const event of events) {
    if (event.isAllDay && event.allDayStart && event.allDayEnd) {
      if (event.allDayStart <= todayDate && event.allDayEnd > todayDate)
        today.push({ ...event, isNow: false });
      else if (
        event.allDayStart > todayDate &&
        event.allDayStart < windowEndDate
      )
        comingUp.push({ ...event, isNow: false });
      continue;
    }
    const start = new Date(event.start);
    const end = new Date(event.end);
    if (end <= now && start < dayEnd) continue;
    if (start < dayEnd && end > dayStart) {
      today.push({ ...event, isNow: start <= now && now < end });
    } else if (start >= dayEnd && start < windowEnd) {
      comingUp.push({ ...event, isNow: false });
    }
  }

  const dayOf = (meeting: MeetingView) =>
    meeting.allDayStart ?? toLocalDate(new Date(meeting.start));
  const byStart = (a: MeetingView, b: MeetingView) =>
    Number(b.isAllDay) - Number(a.isAllDay) || a.start.localeCompare(b.start);
  // Coming up is cut to a few rows, so one day's all-day items must not push
  // tomorrow's meeting out: order by day first.
  const byDay = (a: MeetingView, b: MeetingView) =>
    dayOf(a).localeCompare(dayOf(b)) || byStart(a, b);
  return {
    today: today.sort(byStart),
    comingUp: comingUp.sort(byDay).slice(0, COMING_UP_ROWS),
  };
}

export function formatTodayTitle(now: Date, locale: string) {
  const formatter = new Intl.DateTimeFormat(
    locale === "en" ? "en-GB" : locale,
    {
      weekday: "long",
      day: "numeric",
      month: "long",
    },
  );
  if (locale !== "en") return formatter.format(now);
  const parts = formatter.formatToParts(now);
  const part = (type: string) =>
    parts.find((item) => item.type === type)?.value ?? "";
  return `${part("weekday")}, ${part("day")} ${part("month")}`;
}

export function formatClock(date: Date, locale: string) {
  return new Intl.DateTimeFormat(locale, {
    hour: "numeric",
    minute: "2-digit",
  }).format(date);
}

/** A time for today, a weekday within the week, otherwise a short date. */
export function formatRowTime(date: Date, now: Date, locale: string) {
  if (toLocalDate(date) === toLocalDate(now)) return formatClock(date, locale);
  if (Math.abs(now.getTime() - date.getTime()) < 6 * DAY_MS)
    return new Intl.DateTimeFormat(locale, { weekday: "short" }).format(date);
  return new Intl.DateTimeFormat(locale, {
    day: "numeric",
    month: "short",
  }).format(date);
}

export function toLocalDate(date: Date) {
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${date.getFullYear()}-${month}-${day}`;
}

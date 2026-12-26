import prisma from "@/utils/prisma";
import { getConnectedCalendarConnections } from "@/utils/calendar/event-provider";
import { fetchCalendarEventsInWindow } from "@/utils/calendar/fetch-events-in-window";
import type { CalendarEvent } from "@/utils/calendar/event-types";
import type { Logger } from "@/utils/logger";

const MAX_WINDOW_MS = 8 * 86_400_000;
const MAX_EVENTS_PER_CALENDAR = 100;

export type MeetingRow = {
  id: string;
  emailAccountId: string;
  title: string;
  start: string;
  end: string;
  isAllDay: boolean;
  /** Calendar dates of an all-day event, end excluded, so no timezone moves them. */
  allDayStart?: string;
  allDayEnd?: string;
  url?: string;
  joinUrl?: string;
};

export function parseMeetingWindow(
  start: string | null,
  end: string | null,
): { ok: true; timeMin: Date; timeMax: Date } | { ok: false } {
  if (!start || !end) return { ok: false };
  const timeMin = new Date(start);
  const timeMax = new Date(end);
  if (Number.isNaN(timeMin.getTime()) || Number.isNaN(timeMax.getTime()))
    return { ok: false };
  const span = timeMax.getTime() - timeMin.getTime();
  if (span <= 0 || span > MAX_WINDOW_MS) return { ok: false };
  return { ok: true, timeMin, timeMax };
}

export function toHttpsUrl(value: string | undefined): string | undefined {
  if (!value) return;
  try {
    const url = new URL(value);
    return url.protocol === "https:" ? url.href : undefined;
  } catch {
    return;
  }
}

export async function loadMeetings({
  accounts,
  timeMin,
  timeMax,
  logger,
}: {
  accounts: { id: string }[];
  timeMin: Date;
  timeMax: Date;
  logger: Logger;
}) {
  let hasCalendar = false;
  let someUnreadable = false;
  const rows: MeetingRow[] = [];

  await Promise.all(
    accounts.map(async (account) => {
      try {
        const [connections, expired] = await Promise.all([
          getConnectedCalendarConnections(account.id),
          // Access that ran out stops being "connected"; it is a calendar we
          // cannot read, not one that was never linked.
          prisma.calendarConnection.count({
            where: { emailAccountId: account.id, isConnected: false },
          }),
        ]);
        if (expired > 0) {
          hasCalendar = true;
          someUnreadable = true;
        }
        if (!connections.length) return;
        hasCalendar = true;
        const result = await fetchCalendarEventsInWindow({
          connections,
          emailAccountId: account.id,
          timeMin,
          timeMax,
          maxResultsPerProvider: MAX_EVENTS_PER_CALENDAR,
          logger: logger.with({ emailAccountId: account.id }),
        });
        if (!result.complete) someUnreadable = true;
        for (const event of result.events) {
          if (isDeclined(event)) continue;
          rows.push(toMeetingRow(event, account.id));
        }
      } catch (error) {
        logger.error("Failed to read calendars for today", {
          error,
          emailAccountId: account.id,
        });
        hasCalendar = true;
        someUnreadable = true;
      }
    }),
  );

  const seen = new Set<string>();
  const events = rows
    // Accounts answer in any order; the copy kept must not depend on it.
    .sort(
      (a, b) =>
        a.emailAccountId.localeCompare(b.emailAccountId) ||
        a.id.localeCompare(b.id),
    )
    .filter((row) => {
      const key = `${row.title}|${row.start}|${row.end}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    })
    .sort(
      (a, b) =>
        Number(b.isAllDay) - Number(a.isAllDay) ||
        a.start.localeCompare(b.start) ||
        a.title.localeCompare(b.title),
    );

  return { events, hasCalendar, someUnreadable };
}

function isDeclined(event: CalendarEvent) {
  return (
    event.userDeclined === true ||
    event.attendees.some((attendee) => attendee.self && attendee.declined)
  );
}

function toMeetingRow(event: CalendarEvent, emailAccountId: string) {
  const isAllDay = event.isAllDay === true;
  return {
    id: event.id,
    emailAccountId,
    title: event.title,
    start: event.startTime.toISOString(),
    end: event.endTime.toISOString(),
    isAllDay,
    ...(isAllDay
      ? {
          allDayStart: event.startTime.toISOString().slice(0, 10),
          allDayEnd: event.endTime.toISOString().slice(0, 10),
        }
      : {}),
    url: toHttpsUrl(event.eventUrl),
    joinUrl: toHttpsUrl(event.videoConferenceLink),
  } satisfies MeetingRow;
}

import prisma from "@/utils/prisma";
import { getConnectedCalendarConnections } from "@/utils/calendar/event-provider";
import { fetchCalendarEventsInWindow } from "@/utils/calendar/fetch-events-in-window";
import type { CalendarEvent } from "@/utils/calendar/event-types";
import type { Logger } from "@/utils/logger";
import { withTimeout } from "@/utils/today/with-timeout";
import { toIanaZone } from "@/utils/today/windows-zones";
import { isMicrosoftProvider } from "@/utils/email/provider-types";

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

export function isValidTimeZone(value: string | null): value is string {
  if (!value) return false;
  try {
    new Intl.DateTimeFormat("en", { timeZone: value });
    return true;
  } catch {
    return false;
  }
}

export async function loadMeetings({
  accounts,
  timeMin,
  timeMax,
  timeZone = "UTC",
  logger,
}: {
  accounts: { id: string }[];
  timeMin: Date;
  timeMax: Date;
  /** The viewer's zone: all-day events belong to a date in it. */
  timeZone?: string;
  logger: Logger;
}) {
  let hasCalendar = false;
  let someUnreadable = false;
  const failedCalendars: { emailAccountId: string; provider: string }[] = [];
  const rows: MeetingRow[] = [];

  await Promise.all(
    accounts.map(async (account) => {
      const fail = (provider: string) => {
        someUnreadable = true;
        failedCalendars.push({ emailAccountId: account.id, provider });
      };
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
          fail("");
        }
        if (!connections.length) return;
        hasCalendar = true;
        // Each calendar has its own 8 seconds and its own name if it fails.
        await Promise.all(
          connections.map(async (connection) => {
            try {
              const result = await withTimeout(
                fetchCalendarEventsInWindow({
                  connections: [connection],
                  emailAccountId: account.id,
                  timeMin,
                  timeMax,
                  maxResultsPerProvider: MAX_EVENTS_PER_CALENDAR,
                  logger: logger.with({ emailAccountId: account.id }),
                }),
              );
              if (!result.complete) fail(connection.provider);
              for (const event of result.events) {
                if (isDeclined(event)) continue;
                rows.push(
                  toMeetingRow(
                    event,
                    account.id,
                    connection.provider,
                    timeZone,
                  ),
                );
              }
            } catch (error) {
              logger.error("Failed to read a calendar for today", {
                error,
                emailAccountId: account.id,
              });
              fail(connection.provider);
            }
          }),
        );
      } catch (error) {
        logger.error("Failed to read calendars for today", {
          error,
          emailAccountId: account.id,
        });
        hasCalendar = true;
        fail("");
      }
    }),
  );

  // The same event can sit in two connected mailboxes: the first mailbox keeps
  // it. Two events of one calendar that look alike are both real.
  const owner = new Map<string, string>();
  const events = rows
    // Accounts answer in any order; the copy kept must not depend on it.
    .sort(
      (a, b) =>
        a.emailAccountId.localeCompare(b.emailAccountId) ||
        a.id.localeCompare(b.id),
    )
    .filter((row) => {
      const key = `${row.title}|${row.start}|${row.end}`;
      const first = owner.get(key);
      if (first === undefined) owner.set(key, row.emailAccountId);
      return first === undefined || first === row.emailAccountId;
    })
    .sort(
      (a, b) =>
        Number(b.isAllDay) - Number(a.isAllDay) ||
        a.start.localeCompare(b.start) ||
        a.title.localeCompare(b.title),
    );

  failedCalendars.sort((a, b) =>
    a.emailAccountId.localeCompare(b.emailAccountId),
  );
  return { events, hasCalendar, someUnreadable, failedCalendars };
}

function isDeclined(event: CalendarEvent) {
  return (
    event.userDeclined === true ||
    event.attendees.some((attendee) => attendee.self && attendee.declined)
  );
}

function toMeetingRow(
  rawEvent: CalendarEvent,
  emailAccountId: string,
  provider: string,
  timeZone: string,
) {
  const event = isMicrosoftProvider(provider) ? fromGraph(rawEvent) : rawEvent;
  const isAllDay = event.isAllDay === true;
  const outlookAllDay = isAllDay && isMicrosoftProvider(provider);
  // The date is the creator's: the event's own zone, else the viewer's.
  const eventZone = toIanaZone(event.originalTimeZone) ?? timeZone;
  return {
    id: event.id,
    emailAccountId,
    title: event.title,
    start: event.startTime.toISOString(),
    end: event.endTime.toISOString(),
    isAllDay,
    ...(isAllDay
      ? {
          allDayStart: outlookAllDay
            ? dateInZone(event.startTime, eventZone)
            : event.startTime.toISOString().slice(0, 10),
          allDayEnd: outlookAllDay
            ? dateInZone(event.endTime, eventZone)
            : event.endTime.toISOString().slice(0, 10),
        }
      : {}),
    url: toHttpsUrl(event.eventUrl),
    joinUrl: toHttpsUrl(event.videoConferenceLink),
  } satisfies MeetingRow;
}

// Graph answers in UTC without a zone suffix, and the calendar code reads that
// text as the server's own local time. Reading the wall clock back as UTC gives
// the instant Graph meant, on a server in any zone.
function fromGraph(event: CalendarEvent): CalendarEvent {
  return {
    ...event,
    startTime: wallClockAsUtc(event.startTime),
    endTime: wallClockAsUtc(event.endTime),
  };
}

function wallClockAsUtc(date: Date) {
  return new Date(
    Date.UTC(
      date.getFullYear(),
      date.getMonth(),
      date.getDate(),
      date.getHours(),
      date.getMinutes(),
      date.getSeconds(),
      date.getMilliseconds(),
    ),
  );
}

// An all-day event starts at midnight in its own calendar's zone, which Graph
// gives as a UTC instant. The nearest midnight of that zone is its date.
function dateInZone(instant: Date, timeZone: string) {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    hourCycle: "h23",
  }).formatToParts(instant);
  const part = (type: string) =>
    Number(parts.find((item) => item.type === type)?.value);
  const day = Date.UTC(part("year"), part("month") - 1, part("day"));
  const nearest = part("hour") >= 12 ? day + 86_400_000 : day;
  return new Date(nearest).toISOString().slice(0, 10);
}

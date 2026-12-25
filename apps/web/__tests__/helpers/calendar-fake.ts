// A made-up calendar account for both providers, with just the calls the engine
// calendar reader makes. It refuses a request for any field outside outcome 3
// (description, body, conference data, join links, attachments), so a pass that
// succeeds proves none of those was asked for.

export type FakeEvent = {
  id: string;
  calendarId: string;
  iCalUID: string;
  title: string;
  place?: string;
  start: string; // ISO, or YYYY-MM-DD for all day
  end: string;
  allDay?: boolean;
  organizer?: { address: string; name?: string };
  attendees?: { address: string; name?: string; resource?: boolean }[];
  recurringEventId?: string; // Google series id
  seriesMasterId?: string; // Microsoft series id
  originalStartTime?: string; // Google instance original start
  cancelled?: boolean;
  eventType?: string; // Google workingLocation / focusTime / ...
  url?: string;
  // Planted: never to be asked for, stored, sent or logged.
  description?: string;
  body?: string;
  joinLink?: string;
};

export type FakeCalendar = {
  calendarId: string;
  name: string;
  primary?: boolean;
  gone?: boolean; // answers 404
};

type Call = { name: string; params: any };

const GOOGLE_ALLOWED = new Set([
  "nextPageToken",
  "items",
  "id",
  "iCalUID",
  "status",
  "eventType",
  "recurringEventId",
  "originalStartTime",
  "start",
  "end",
  "summary",
  "location",
  "htmlLink",
  "organizer",
  "attendees",
  "email",
  "displayName",
  "resource",
]);

const MICROSOFT_ALLOWED = new Set([
  "id",
  "iCalUId",
  "type",
  "seriesMasterId",
  "subject",
  "start",
  "end",
  "isAllDay",
  "isCancelled",
  "location",
  "organizer",
  "attendees",
  "webLink",
]);

export class FakeCalendarAccount {
  provider: "google" | "microsoft";
  calendars: FakeCalendar[] = [];
  events: FakeEvent[] = [];
  calls: Call[] = [];
  beforeCall: ((name: string, count: number) => Promise<void> | void) | null =
    null;
  // Answer 429 with this Retry-After (seconds) on the next events request.
  rateLimitSeconds: number | null = null;
  // A next link pointing somewhere other than Graph, to prove it is not followed.
  evilNextLink = false;
  graphBase = "https://graph.microsoft.com";

  constructor(provider: "google" | "microsoft") {
    this.provider = provider;
  }

  addCalendar(calendar: FakeCalendar) {
    this.calendars.push(calendar);
    return calendar;
  }

  add(event: Partial<FakeEvent> & { id: string; calendarId: string }) {
    const full: FakeEvent = {
      iCalUID: `uid-${event.id}@example.invalid`,
      title: `Meeting ${event.id}`,
      start: "2026-12-20T10:00:00Z",
      end: "2026-12-20T11:00:00Z",
      description: "DESCRIPTIONWORD",
      body: "BODYWORD",
      joinLink: "https://meet.example.invalid/JOINWORD",
      ...event,
    };
    this.events.push(full);
    return full;
  }

  remove(id: string) {
    this.events = this.events.filter((e) => e.id !== id);
  }

  count(name: string) {
    return this.calls.filter((c) => c.name === name).length;
  }

  private kept(calendarId: string, timeMin: string, timeMax: string) {
    const min = Date.parse(timeMin);
    const max = Date.parse(timeMax);
    return this.events
      .filter((e) => e.calendarId === calendarId)
      .filter((e) => {
        const start = Date.parse(e.allDay ? `${e.start}T00:00:00Z` : e.start);
        const end = Date.parse(e.allDay ? `${e.end}T00:00:00Z` : e.end);
        return start < max && end > min;
      })
      .sort((a, b) => (a.id < b.id ? -1 : 1));
  }

  private async call<T>(name: string, params: any, run: () => T): Promise<T> {
    this.calls.push({ name, params });
    await this.beforeCall?.(name, this.count(name));
    if (this.rateLimitSeconds !== null && name !== "calendarList.list") {
      const seconds = this.rateLimitSeconds;
      this.rateLimitSeconds = null;
      throw httpError(429, { "retry-after": String(seconds) });
    }
    return run();
  }

  // ---- Google ----
  google = {
    calendarList: {
      list: () =>
        this.call("calendarList.list", {}, () => ({
          data: {
            items: this.calendars.map((c) => ({
              id: c.calendarId,
              summary: c.name,
              primary: c.primary ?? false,
              timeZone: "UTC",
            })),
          },
        })),
    },
    events: {
      list: (params: any) =>
        this.call("events.list", params, () => {
          checkFields(params.fields, GOOGLE_ALLOWED, "Google");
          const calendar = this.calendars.find(
            (c) => c.calendarId === params.calendarId,
          );
          if (!calendar || calendar.gone) throw httpError(404);
          const events = this.kept(
            params.calendarId,
            params.timeMin,
            params.timeMax,
          );
          const start = params.pageToken
            ? Number(params.pageToken.slice(1))
            : 0;
          const end = start + (params.maxResults ?? 500);
          return {
            data: {
              items: events.slice(start, end).map((e) => this.renderGoogle(e)),
              nextPageToken: end < events.length ? `p${end}` : undefined,
            },
          };
        }),
    },
  } as never;

  private renderGoogle(e: FakeEvent) {
    return {
      id: e.id,
      iCalUID: e.iCalUID,
      status: e.cancelled ? "cancelled" : "confirmed",
      eventType: e.eventType ?? "default",
      recurringEventId: e.recurringEventId,
      originalStartTime: e.originalStartTime
        ? { dateTime: e.originalStartTime }
        : undefined,
      summary: e.title,
      location: e.place,
      htmlLink: e.url ?? `https://calendar.google.com/event?eid=${e.id}`,
      start: e.allDay ? { date: e.start } : { dateTime: e.start },
      end: e.allDay ? { date: e.end } : { dateTime: e.end },
      organizer: e.organizer
        ? { email: e.organizer.address, displayName: e.organizer.name }
        : undefined,
      attendees: e.attendees?.map((a) => ({
        email: a.address,
        displayName: a.name,
        resource: a.resource ?? false,
      })),
      // Never rendered: the reader must not ask for these.
      description: e.description,
      hangoutLink: e.joinLink,
    };
  }

  // ---- Microsoft ----
  microsoft = {
    api: (path: string) => {
      const state: any = { path, query: {}, headers: {} };
      const builder: any = {
        query: (q: any) => {
          Object.assign(state.query, q);
          return builder;
        },
        top: (n: number) => {
          state.top = n;
          return builder;
        },
        header: (k: string, v: string) => {
          state.headers[k] = v;
          return builder;
        },
        select: (s: string) => {
          state.select = s;
          return builder;
        },
        get: () =>
          this.call("graph.get", state, () => {
            const url = path.startsWith("http") ? new URL(path) : null;
            const pathname = url ? decodeURIComponent(url.pathname) : path;
            if (pathname.endsWith("/me/calendars")) {
              return {
                value: this.calendars.map((c) => ({
                  id: c.calendarId,
                  name: c.name,
                  isDefaultCalendar: c.primary ?? false,
                })),
              };
            }
            const match = pathname.match(/\/calendars\/([^/]+)\/calendarView$/);
            if (!match) throw httpError(404);
            checkFields(state.select, MICROSOFT_ALLOWED, "Microsoft");
            const calendarId = decodeURIComponent(match[1]);
            const calendar = this.calendars.find(
              (c) => c.calendarId === calendarId,
            );
            if (!calendar || calendar.gone) throw httpError(404);
            const skip = url
              ? Number(url.searchParams.get("$skiptoken") ?? "0")
              : 0;
            const events = this.kept(
              calendarId,
              state.query.startDateTime,
              state.query.endDateTime,
            );
            const end = skip + (state.top ?? 500);
            const nextLink =
              end < events.length
                ? this.evilNextLink
                  ? "https://attacker.example.invalid/me/calendars/x/calendarView"
                  : `${this.graphBase}/v1.0/me/calendars/${encodeURIComponent(calendarId)}/calendarView?$skiptoken=${end}`
                : undefined;
            return {
              value: events
                .slice(skip, end)
                .map((e) => this.renderMicrosoft(e)),
              "@odata.nextLink": nextLink,
            };
          }),
      };
      return builder;
    },
  } as never;

  private renderMicrosoft(e: FakeEvent) {
    return {
      id: e.id,
      iCalUId: e.iCalUID,
      type: e.seriesMasterId ? "occurrence" : "singleInstance",
      seriesMasterId: e.seriesMasterId,
      subject: e.title,
      isAllDay: e.allDay ?? false,
      isCancelled: e.cancelled ?? false,
      // Graph returns UTC wall time with no zone mark when Prefer UTC is set.
      start: { dateTime: stripZone(e.start), timeZone: "UTC" },
      end: { dateTime: stripZone(e.end), timeZone: "UTC" },
      location: e.place ? { displayName: e.place } : undefined,
      webLink: e.url ?? `https://outlook.office.com/calendar/item/${e.id}`,
      organizer: e.organizer
        ? {
            emailAddress: {
              address: e.organizer.address,
              name: e.organizer.name,
            },
          }
        : undefined,
      attendees: e.attendees?.map((a) => ({
        emailAddress: { address: a.address, name: a.name },
        type: a.resource ? "resource" : "required",
      })),
      // Never rendered: the reader must not ask for these.
      body: { content: e.body },
      bodyPreview: e.body,
      onlineMeeting: { joinUrl: e.joinLink },
    };
  }
}

function stripZone(iso: string): string {
  return iso.replace(/Z$/, "").replace(/\.\d{3}$/, ".0000000");
}

function checkFields(
  fields: string | undefined,
  allowed: Set<string>,
  provider: string,
) {
  if (!fields) return;
  for (const token of fields.split(/[,()]/)) {
    const name = token.trim();
    if (name && !allowed.has(name)) {
      throw new Error(`${provider} asked for a forbidden field: ${name}`);
    }
  }
}

export function httpError(status: number, headers?: Record<string, string>) {
  const error = new Error(`http ${status}`) as Error & {
    code: number;
    status: number;
    response: { status: number; headers: Record<string, string> };
  };
  error.code = status;
  error.status = status;
  error.response = { status, headers: headers ?? {} };
  return error;
}

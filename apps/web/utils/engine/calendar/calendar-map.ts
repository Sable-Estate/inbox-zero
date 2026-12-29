import { createHash } from "node:crypto";
import { TZDate } from "@date-fns/tz";
import type { EngineItem } from "@/utils/engine/types";
import { createScopedLogger } from "@/utils/logger";
import { toIanaZone } from "@/utils/today/windows-zones";

const logger = createScopedLogger("engine-calendar-map");

// Only the fields outcome 3 asks for. Nothing here carries a description, a
// body, conference data, a join link or an attachment.
export type GoogleEvent = {
  id?: string;
  iCalUID?: string;
  status?: string;
  eventType?: string;
  recurringEventId?: string;
  originalStartTime?: { dateTime?: string; date?: string };
  start?: { dateTime?: string; date?: string };
  end?: { dateTime?: string; date?: string };
  summary?: string;
  location?: string;
  htmlLink?: string;
  organizer?: { email?: string; displayName?: string };
  attendees?: { email?: string; displayName?: string; resource?: boolean }[];
};

export type MicrosoftEvent = {
  id?: string;
  iCalUId?: string;
  type?: string;
  seriesMasterId?: string;
  subject?: string;
  start?: { dateTime?: string; timeZone?: string };
  end?: { dateTime?: string; timeZone?: string };
  isAllDay?: boolean;
  isCancelled?: boolean;
  location?: { displayName?: string };
  organizer?: { emailAddress?: { address?: string; name?: string } };
  attendees?: {
    emailAddress?: { address?: string; name?: string };
    type?: string;
  }[];
  webLink?: string;
};

export type MappedEvent = { item: EngineItem; mark: string };

const sha256 = (value: string) =>
  createHash("sha256").update(value).digest("hex");

// A Google repeat keeps the series iCalUID, so the original start tells its
// instances apart; moving an instance changes its start but not its original
// start, so the item id stays. Microsoft gives each repeat its own iCalUId.
export function googleEventItemId(event: GoogleEvent, scope: string): string {
  if (!event.iCalUID) return accountScopedId(scope, event.id);
  if (event.recurringEventId && event.originalStartTime) {
    const original =
      event.originalStartTime.dateTime ?? event.originalStartTime.date ?? "";
    return sha256(`${event.iCalUID}@${original}`);
  }
  return sha256(event.iCalUID);
}

export function microsoftEventItemId(
  event: MicrosoftEvent,
  scope: string,
): string {
  return event.iCalUId
    ? sha256(event.iCalUId)
    : accountScopedId(scope, event.id);
}

// An iCalUID names one meeting everywhere, so two accounts holding it are one
// item. A provider's own event id is only unique inside its account — Google
// lets the caller choose it — so without a UID the account joins the identity
// and two accounts' unrelated events never become one item.
function accountScopedId(scope: string, id?: string): string {
  return sha256(`${scope}:${id ?? ""}`);
}

const GOOGLE_KEPT_OUT = new Set([
  "workingLocation",
  "focusTime",
  "outOfOffice",
  "birthday",
]);

export function mapGoogleEvent(
  event: GoogleEvent,
  version: number,
  scope: string,
): MappedEvent | null {
  if (event.status === "cancelled") return null;
  if (event.eventType && GOOGLE_KEPT_OUT.has(event.eventType)) return null;
  const title = event.summary;
  const place = placeLabel(event.location);
  if (!title?.trim() && !place) return null;

  const thread = event.recurringEventId ?? undefined;
  const item: EngineItem = {
    item_id: googleEventItemId(event, scope),
    kind: "event",
    version,
    op: "upsert",
    ...(title ? { title } : {}),
    people: people(
      event.organizer?.email,
      event.organizer?.displayName,
      (event.attendees ?? []).map((a) => ({
        address: a.email,
        name: a.displayName,
        resource: a.resource,
      })),
    ),
    dates: {
      start_at: googleTime(event.start),
      end_at: googleTime(event.end),
    },
    ...(thread
      ? { container: { thread }, links: { provider_thread_id: thread } }
      : {}),
    ...(place ? { labels: [place] } : {}),
    ...(event.htmlLink ? { url: event.htmlLink } : {}),
  };
  return { item, mark: contentMark(item) };
}

export function mapMicrosoftEvent(
  event: MicrosoftEvent,
  version: number,
  scope: string,
): MappedEvent | null {
  if (event.isCancelled || event.type === "seriesMaster") return null;
  const title = event.subject;
  const place = placeLabel(event.location?.displayName);
  if (!title?.trim() && !place) return null;

  const thread = event.seriesMasterId ?? undefined;
  const item: EngineItem = {
    item_id: microsoftEventItemId(event, scope),
    kind: "event",
    version,
    op: "upsert",
    ...(title ? { title } : {}),
    people: people(
      event.organizer?.emailAddress?.address,
      event.organizer?.emailAddress?.name,
      (event.attendees ?? []).map((a) => ({
        address: a.emailAddress?.address,
        name: a.emailAddress?.name,
        resource: a.type === "resource",
      })),
    ),
    dates: {
      start_at: microsoftTime(
        event.start?.dateTime,
        event.isAllDay,
        event.start?.timeZone,
      ),
      end_at: microsoftTime(
        event.end?.dateTime,
        event.isAllDay,
        event.end?.timeZone,
      ),
    },
    ...(thread
      ? { container: { thread }, links: { provider_thread_id: thread } }
      : {}),
    ...(place ? { labels: [place] } : {}),
    ...(event.webLink ? { url: event.webLink } : {}),
  };
  return { item, mark: contentMark(item) };
}

export function deleteEventItem(itemId: string, version: number): EngineItem {
  return { item_id: itemId, kind: "event", version, op: "delete" };
}

// The contract has no place field, so the place is the one label, where word
// search finds it. A place holding a web address is left out: meeting links
// carry passwords.
export function placeLabel(location?: string): string | undefined {
  const place = location?.trim();
  if (!place) return;
  if (/https?:\/\/|www\./i.test(place)) return;
  return place;
}

// The hash of exactly the content fields sent; the version moves every pass and
// is not part of it, so an unchanged event keeps its mark and is not sent again.
function contentMark(item: EngineItem): string {
  const { version: _version, ...content } = item;
  return sha256(JSON.stringify(content));
}

function people(
  organizerAddress: string | undefined,
  organizerName: string | undefined,
  attendees: {
    address?: string;
    name?: string;
    resource?: boolean;
  }[],
): EngineItem["people"] {
  const out: NonNullable<EngineItem["people"]> = [];
  const seen = new Set<string>();
  const add = (
    address: string | undefined,
    name: string | undefined,
    role: string,
  ) => {
    const lower = address?.toLowerCase().trim();
    if (!lower?.includes("@") || seen.has(lower)) return;
    seen.add(lower);
    out.push({
      address: lower,
      ...(name && name !== lower ? { name } : {}),
      role,
    });
  };
  add(organizerAddress, organizerName, "organizer");
  for (const attendee of attendees) {
    if (attendee.resource) continue; // no rooms
    add(attendee.address, attendee.name, "attendee");
  }
  return out;
}

function googleTime(time?: {
  dateTime?: string;
  date?: string;
}): string | undefined {
  if (time?.dateTime) return iso(time.dateTime);
  // All day: midnight UTC of the calendar's own date.
  if (time?.date) return `${time.date}T00:00:00.000Z`;
  return;
}

// Graph answers in the asked zone. With Prefer UTC the wall time is UTC with no
// zone mark, so add Z. When the answer names another zone, the wall time is in
// that zone (an IANA or a Windows name) and is converted to the instant it
// names, never taken as UTC. All
// day is midnight UTC of the calendar's own dates.
function microsoftTime(
  dateTime: string | undefined,
  isAllDay: boolean | undefined,
  timeZone?: string,
): string | undefined {
  if (!dateTime) return;
  if (isAllDay) return `${dateTime.slice(0, 10)}T00:00:00.000Z`;
  if (/(?:Z|[+-]\d{2}:?\d{2})$/.test(dateTime)) return iso(dateTime);
  const zone = toIanaZone(timeZone);
  if (timeZone && !zone) logger.warn("Unknown Microsoft time zone name");
  if (zone && zone !== "UTC") {
    const converted = zonedWallToUtc(dateTime, zone);
    if (converted) return converted;
  }
  return iso(`${dateTime}Z`);
}

// The instant a wall clock in a named zone stands for. A zone the runtime cannot
// resolve leaves the time as it came (Graph names IANA zones with Prefer UTC).
function zonedWallToUtc(dateTime: string, zone: string): string | undefined {
  const m = dateTime.match(
    /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d+)?$/,
  );
  if (!m) return;
  const zoned = new TZDate(
    Number(m[1]),
    Number(m[2]) - 1,
    Number(m[3]),
    Number(m[4]),
    Number(m[5]),
    Number(m[6]),
    zone,
  );
  const ms = zoned.getTime();
  return Number.isNaN(ms) ? undefined : new Date(ms).toISOString();
}

function iso(value: string): string | undefined {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? undefined : date.toISOString();
}

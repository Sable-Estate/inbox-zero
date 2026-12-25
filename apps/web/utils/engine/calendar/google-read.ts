import type { calendar_v3 } from "@googleapis/calendar";
import type { GoogleEvent } from "@/utils/engine/calendar/calendar-map";
import { withRequestTimeout } from "@/utils/engine/calendar/request";

// Exactly the fields outcome 3 asks for: never the description, body,
// conference data, join links or attachments.
const GOOGLE_FIELDS =
  "nextPageToken,items(id,iCalUID,status,eventType,recurringEventId,originalStartTime,start,end,summary,location,htmlLink,organizer(email,displayName),attendees(email,displayName,resource))";

const PAGE_SIZE = 500;

// Every page of one calendar's window, one request at a time.
export async function* googleCalendarPages({
  client,
  calendarId,
  after,
  before,
}: {
  client: calendar_v3.Calendar;
  calendarId: string;
  after: Date;
  before: Date;
}): AsyncGenerator<GoogleEvent[]> {
  let pageToken: string | undefined;
  do {
    const response = await withRequestTimeout(() =>
      client.events.list({
        calendarId,
        timeMin: after.toISOString(),
        timeMax: before.toISOString(),
        singleEvents: true,
        maxResults: PAGE_SIZE,
        pageToken,
        fields: GOOGLE_FIELDS,
      }),
    );
    yield (response.data.items ?? []) as GoogleEvent[];
    pageToken = response.data.nextPageToken ?? undefined;
  } while (pageToken);
}

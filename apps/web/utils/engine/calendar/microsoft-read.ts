import type { Client } from "@microsoft/microsoft-graph-client";
import type { MicrosoftEvent } from "@/utils/engine/calendar/calendar-map";
import { withRequestTimeout } from "@/utils/engine/calendar/request";
import { safeGraphNextLink } from "@/utils/outlook/graph-next-link";

// Exactly the fields outcome 3 asks for: never the body, bodyPreview,
// conference data, join links or attachments.
const MICROSOFT_SELECT =
  "id,iCalUId,type,seriesMasterId,subject,start,end,isAllDay,isCancelled,location,organizer,attendees,webLink";

const PAGE_SIZE = 500;

// Every page of one calendar's window, one request at a time. The next link is
// followed only to a Graph address (or the test address) and this calendar's
// calendarView, never anywhere else. Every page asks for UTC, so a page after
// the first is not answered in the mailbox's own zone.
export async function* microsoftCalendarPages({
  client,
  calendarId,
  after,
  before,
}: {
  client: Client;
  calendarId: string;
  after: Date;
  before: Date;
}): AsyncGenerator<MicrosoftEvent[]> {
  const path = `/me/calendars/${encodeURIComponent(calendarId)}/calendarView`;
  let request = client
    .api(path)
    .query({
      startDateTime: after.toISOString(),
      endDateTime: before.toISOString(),
    })
    .top(PAGE_SIZE)
    .header("Prefer", 'outlook.timezone="UTC"')
    .select(MICROSOFT_SELECT);
  for (;;) {
    const response = await withRequestTimeout(() => request.get());
    yield (response.value ?? []) as MicrosoftEvent[];
    const nextLink = response["@odata.nextLink"] as string | undefined;
    if (!nextLink) return;
    const resolved = safeGraphNextLink(
      nextLink,
      `/calendars/${calendarId}/calendarView`,
    );
    if (!resolved) return;
    request = client
      .api(resolved)
      .header("Prefer", 'outlook.timezone="UTC"')
      .select(MICROSOFT_SELECT);
  }
}

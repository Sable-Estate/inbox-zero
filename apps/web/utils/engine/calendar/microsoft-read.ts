import type { Client } from "@microsoft/microsoft-graph-client";
import { env } from "@/env";
import type { MicrosoftEvent } from "@/utils/engine/calendar/calendar-map";
import { withRequestTimeout } from "@/utils/engine/calendar/request";

// Exactly the fields outcome 3 asks for: never the body, bodyPreview,
// conference data, join links or attachments.
const MICROSOFT_SELECT =
  "id,iCalUId,type,seriesMasterId,subject,start,end,isAllDay,isCancelled,location,organizer,attendees,webLink";

const PAGE_SIZE = 500;

const GRAPH_HOSTS = new Set([
  "graph.microsoft.com",
  "graph.microsoft.us",
  "dod-graph.microsoft.us",
  "graph.microsoft.de",
  "microsoftgraph.chinacloudapi.cn",
  "canary.graph.microsoft.com",
]);

// Every page of one calendar's window, one request at a time. The next link is
// followed only to a Graph address (or the test address) and this calendar's
// calendarView, never anywhere else.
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
    const resolved = safeNextLink(nextLink, calendarId);
    if (!resolved) return;
    request = client.api(resolved);
  }
}

function safeNextLink(nextLink: string, calendarId: string): string | null {
  let url: URL;
  try {
    url = new URL(nextLink);
  } catch {
    return null;
  }
  const hosts = new Set(GRAPH_HOSTS);
  if (env.MICROSOFT_BASE_URL) {
    try {
      hosts.add(new URL(env.MICROSOFT_BASE_URL).hostname.toLowerCase());
    } catch {
      // An unusable test address adds no allowed host.
    }
  }
  if (!hosts.has(url.hostname.toLowerCase())) return null;
  let path: string;
  try {
    path = decodeURIComponent(url.pathname);
  } catch {
    return null;
  }
  if (!path.endsWith(`/calendars/${calendarId}/calendarView`)) return null;
  return nextLink;
}

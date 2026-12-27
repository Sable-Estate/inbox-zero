import type { SearchItem } from "@/utils/search/search-everything";
import { prefixPath } from "@/utils/path";

export type SearchOpenTarget =
  | { type: "internal"; href: string }
  | { type: "external"; href: string }
  | { type: "none"; folder: string | null };

/**
 * An item in several mailboxes opens in the active one when it is there,
 * else the first. A mail opens at the matching message, and the address it was
 * found from lets the reader go back to the results. A file without a link shows its folder and is not clickable.
 */
export function searchItemOpenTarget(
  item: SearchItem,
  activeEmailAccountId: string,
  backTo?: string,
): SearchOpenTarget {
  const open = item.open;
  if (open.kind === "email") {
    const location =
      open.locations.find(
        (candidate) => candidate.emailAccountId === activeEmailAccountId,
      ) ?? open.locations[0];
    if (!location) return { type: "none", folder: null };
    const params = new URLSearchParams({ "thread-id": location.threadId });
    // Only a search opens at the matching mail and can be returned to.
    if (backTo) {
      params.set("message-id", location.messageId);
      params.set("back", backTo);
    }
    return {
      type: "internal",
      href: prefixPath(location.emailAccountId, `/mail?${params.toString()}`),
    };
  }
  if (open.kind === "chat") {
    const params = new URLSearchParams({
      conversationId: open.conversationId,
    });
    return {
      type: "internal",
      href: prefixPath(open.emailAccountId, `/mail/chats?${params.toString()}`),
    };
  }
  if (open.kind === "event") {
    const url = calendarEventUrl(open.url);
    return url
      ? { type: "external", href: url }
      : { type: "none", folder: null };
  }
  if (open.url) return { type: "external", href: open.url };
  return { type: "none", folder: open.folder };
}

const CALENDAR_HOSTS = new Set([
  "calendar.google.com",
  "www.google.com",
  "outlook.office.com",
  "outlook.office365.com",
  "outlook.live.com",
]);

// Only an https link to a Google or Microsoft calendar opens. Anything else —
// another site, a look-alike host, plain http, a script or data URL — leaves the
// row unlinked rather than sending the person somewhere unexpected.
function calendarEventUrl(value: string | null): string | null {
  if (!value) return null;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" || !CALENDAR_HOSTS.has(url.hostname))
    return null;
  if (!url.pathname.startsWith("/calendar/")) return null;
  // Google's own link can open the editor for the organizer; VIEW shows the event.
  if (url.pathname === "/calendar/event")
    url.searchParams.set("action", "VIEW");
  return url.toString();
}

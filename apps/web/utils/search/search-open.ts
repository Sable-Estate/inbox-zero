import type { SearchItem } from "@/utils/search/search-everything";
import { prefixPath } from "@/utils/path";

export type SearchOpenTarget =
  | { type: "internal"; href: string }
  | { type: "external"; href: string }
  | { type: "none"; folder: string | null };

/**
 * An item in several mailboxes opens in the active one when it is there,
 * else the first. A file without a link shows its folder and is not clickable.
 */
export function searchItemOpenTarget(
  item: SearchItem,
  activeEmailAccountId: string,
): SearchOpenTarget {
  const open = item.open;
  if (open.kind === "email") {
    const location =
      open.locations.find(
        (candidate) => candidate.emailAccountId === activeEmailAccountId,
      ) ?? open.locations[0];
    if (!location) return { type: "none", folder: null };
    const params = new URLSearchParams({ "thread-id": location.threadId });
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
  if (open.url) return { type: "external", href: open.url };
  return { type: "none", folder: open.folder };
}

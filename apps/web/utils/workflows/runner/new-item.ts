import type { SearchRequest, SearchResponse } from "@/utils/engine/types";
import type { WorkflowTrigger } from "@/utils/engine/workflow-types";
import { LOOK_BACK_MS } from "@/utils/workflows/runner/limits";

type NewItemTrigger = Extract<WorkflowTrigger, { type: "new_item" }>;
type FoundItem = SearchResponse["items"][number];

export type ItemFilterContext = {
  // Addresses of the person's own mailboxes, lowercase.
  ownAddresses: Set<string>;
  // The person's own user ids in chats (ChatReadConnection.providerUserId).
  ownChatUserIds: Set<string>;
};

// Words must all match (in title, names and labels, not in the body), tags
// must all match, one inner list of people means any of them, sources mean
// any of them.
export function buildNewItemSearch({
  match,
  since,
  now,
}: {
  match: NewItemTrigger["match"];
  since: Date | null;
  now: Date;
}): SearchRequest {
  const lookBack = now.getTime() - LOOK_BACK_MS;
  const from = new Date(Math.max(since?.getTime() ?? 0, lookBack));
  const filters: NonNullable<SearchRequest["filters"]> = {
    dates: { from: from.toISOString() },
  };
  if (match.sources?.length) {
    filters.source = match.sources as NonNullable<
      SearchRequest["filters"]
    >["source"];
  }
  if (match.people?.length) filters.people = [match.people];
  if (match.tags?.length) filters.item_tags = match.tags;
  if (match.subject_id) filters.project = match.subject_id;
  return {
    ...(match.words?.length && { query: match.words.join(" ") }),
    filters,
    limit: 100,
  };
}

export function sentTime(item: FoundItem) {
  const dates = item.dates;
  const value = dates?.sent_at ?? dates?.created_at ?? dates?.start_at;
  return value ? new Date(value) : null;
}

// Items that never start a run, whatever the match says.
export function keepsAsTrigger({
  item,
  match,
  context,
}: {
  item: FoundItem;
  match: NewItemTrigger["match"];
  context: ItemFilterContext;
}) {
  if ((item as { shared?: boolean }).shared) return false;
  const isMail = item.source === "gmail" || item.source === "microsoft_mail";
  if (item.kind === "file" && (isMail || item.source === "attachment")) {
    return false;
  }
  if (!sentTime(item)) return false;
  if (item.container?.folder === "sent") return false;

  const sender = item.people?.find((p) => p.role === "from");
  if (isMail && sender?.address) {
    if (context.ownAddresses.has(sender.address.toLowerCase())) return false;
  }
  if (item.kind === "message" && sender?.handle) {
    if (context.ownChatUserIds.has(sender.handle)) return false;
  }

  // For mail and chats a named person must be the sender, not only in copy.
  if (match.people?.length && (isMail || item.kind === "message")) {
    const wanted = new Set(match.people.map((p) => p.toLowerCase()));
    const senderIds = [sender?.address, sender?.handle, sender?.name]
      .filter((v): v is string => !!v)
      .map((v) => v.toLowerCase());
    if (!senderIds.some((id) => wanted.has(id))) return false;
  }
  return true;
}

export function itemRunKey(item: { connection_id: string; item_id: string }) {
  return `item:${item.connection_id}:${item.item_id}`;
}

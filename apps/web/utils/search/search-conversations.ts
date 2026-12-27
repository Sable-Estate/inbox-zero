import type { SearchItem } from "@/utils/search/search-everything";

export type SearchRowItem = { item: SearchItem; mailCount: number };

/**
 * Mails of one conversation stand once, as their newest matching mail, with how
 * many matched. The row keeps the place its conversation first had. Other kinds
 * pass through unchanged.
 */
export function collapseEmailConversations(
  items: SearchItem[],
): SearchRowItem[] {
  const rows: SearchRowItem[] = [];
  const byConversation = new Map<string, SearchRowItem>();
  for (const item of items) {
    if (item.kind !== "email") {
      rows.push({ item, mailCount: 1 });
      continue;
    }
    const key = conversationKey(item);
    const existing = byConversation.get(key);
    if (!existing) {
      const row = { item, mailCount: 1 };
      byConversation.set(key, row);
      rows.push(row);
      continue;
    }
    existing.mailCount += 1;
    existing.item = joinMailboxes(existing.item, item);
  }
  return rows;
}

// The newer mail stands for the row; the mailboxes of both stay on it.
function joinMailboxes(first: SearchItem, second: SearchItem): SearchItem {
  const [older, newer] =
    time(second) > time(first) ? [first, second] : [second, first];
  const accounts = [...new Set([...newer.accounts, ...older.accounts])];
  if (newer.open.kind !== "email" || older.open.kind !== "email") {
    return { ...newer, accounts };
  }
  const locations = [...newer.open.locations];
  for (const location of older.open.locations) {
    const known = locations.some(
      (candidate) =>
        candidate.emailAccountId === location.emailAccountId &&
        candidate.messageId === location.messageId,
    );
    if (!known) locations.push(location);
  }
  return { ...newer, accounts, open: { ...newer.open, locations } };
}

function conversationKey(item: SearchItem): string {
  if (item.conversation) return `conversation:${item.conversation}`;
  const account = item.open.kind === "email" ? item.open.emailAccountId : "";
  return `thread:${account}:${item.threadId ?? item.id}`;
}

function time(item: SearchItem): number {
  if (!item.date) return Number.NEGATIVE_INFINITY;
  const parsed = Date.parse(item.date);
  return Number.isNaN(parsed) ? Number.NEGATIVE_INFINITY : parsed;
}

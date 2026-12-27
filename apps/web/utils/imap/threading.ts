import { createHash } from "node:crypto";

export type ThreadHeaders = {
  messageId?: string | null;
  inReplyTo?: string | null;
  references?: string | null;
};

type KnownMessage = ThreadHeaders & { threadId: string };

export function parseMessageIdList(value: string | null | undefined): string[] {
  if (!value) return [];
  return value.match(/<[^<>\s]+>/g) ?? [];
}

export function threadIdForRoot(rootMessageId: string): string {
  return `t${createHash("sha1").update(rootMessageId).digest("hex").slice(0, 24)}`;
}

/**
 * Threads follow Message-ID, In-Reply-To and References only. The subject is
 * never looked at: two mails with the same subject stay in different threads
 * unless a header links them. `known` holds the messages already indexed that
 * mention any of the ids involved.
 */
export function assignThreadId(
  message: ThreadHeaders,
  known: KnownMessage[],
): { threadId: string; mergedThreadIds: string[] } {
  const linked = new Set<string>();
  if (message.messageId) linked.add(message.messageId);
  for (const id of parseMessageIdList(message.inReplyTo)) linked.add(id);
  for (const id of parseMessageIdList(message.references)) linked.add(id);

  const threads = new Set<string>();
  for (const other of known) {
    const otherIds = new Set<string>();
    if (other.messageId) otherIds.add(other.messageId);
    for (const id of parseMessageIdList(other.inReplyTo)) otherIds.add(id);
    for (const id of parseMessageIdList(other.references)) otherIds.add(id);
    const sharesId = [...otherIds].some((id) => linked.has(id));
    if (sharesId) threads.add(other.threadId);
  }

  if (threads.size > 0) {
    const [threadId, ...rest] = [...threads].sort();
    return { threadId: threadId as string, mergedThreadIds: rest };
  }

  const root =
    parseMessageIdList(message.references)[0] ??
    parseMessageIdList(message.inReplyTo)[0] ??
    message.messageId ??
    `<no-id-${Math.random().toString(36).slice(2)}>`;
  return { threadId: threadIdForRoot(root), mergedThreadIds: [] };
}

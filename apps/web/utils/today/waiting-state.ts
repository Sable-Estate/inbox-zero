import { extractEmailAddress, isSameEmailAddress } from "@/utils/email";
import { internalDateToDate } from "@/utils/date";
import { getAutomaticKind } from "@/utils/reply-tracker/automatic-message";
import type { ParsedMessageHeaders } from "@/utils/types";

type ThreadMessage = {
  id: string;
  labelIds?: string[];
  internalDate?: string | null;
  date?: string;
  snippet?: string;
  subject?: string;
  headers: Partial<ParsedMessageHeaders>;
};

export type WaitingState = {
  /** The message the row is about; the wait is counted from it. */
  message: ThreadMessage;
  /** The tracked mail came from the other person (a promise): never late. */
  fromOthers: boolean;
};

/**
 * Decides from a conversation already read whether the person still waits on
 * an answer. Automatic answers and binned messages are left out first. Null
 * means there is nothing to wait for.
 */
export function decideWaiting({
  messages,
  trackedMessageId,
  ownEmail,
}: {
  messages: ThreadMessage[];
  trackedMessageId: string;
  ownEmail: string;
}): WaitingState | null {
  const isOwn = (message: ThreadMessage) =>
    Boolean(message.labelIds?.includes("SENT")) ||
    isSameEmailAddress(
      extractEmailAddress(message.headers.from ?? ""),
      ownEmail,
    );

  const real = messages.filter(
    (message) =>
      !isBinned(message.labelIds) && getAutomaticKind(message) !== "automatic",
  );
  const newestFirst = real
    .map((message, index) => ({ message, index }))
    .sort((a, b) => timeOf(b.message) - timeOf(a.message) || b.index - a.index)
    .map(({ message }) => message);
  const newest = newestFirst[0];
  if (!newest) return null;
  if (getAutomaticKind(newest) === "failed-delivery") return null;

  // A thread whose tracked mail is gone is read from its last message.
  const tracked =
    messages.find((message) => message.id === trackedMessageId) ??
    messages[messages.length - 1];

  if (isOwn(newest)) return { message: newest, fromOthers: false };

  // Someone else wrote last: an answer, unless it is the mail we track (a promise).
  if (tracked && newest.id === tracked.id)
    return { message: newest, fromOthers: true };
  return null;
}

export function messageDate(message: ThreadMessage) {
  return internalDateToDate(message.internalDate ?? message.date, {
    fallbackToNow: false,
  });
}

function timeOf(message: ThreadMessage) {
  const time = messageDate(message).getTime();
  return Number.isNaN(time) ? 0 : time;
}

function isBinned(labelIds: string[] | undefined) {
  return Boolean(labelIds?.some((id) => id === "TRASH" || id === "SPAM"));
}

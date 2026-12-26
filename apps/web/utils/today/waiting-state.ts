import { extractEmailAddress, isSameEmailAddress } from "@/utils/email";
import { internalDateToDate } from "@/utils/date";
import {
  failedNoticeNamesRecipient,
  getAutomaticKind,
} from "@/utils/reply-tracker/automatic-message";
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

  const unbinned = messages.filter((message) => !isBinned(message.labelIds));
  const real = unbinned.filter((message) => !getAutomaticKind(message));
  const newestFirst = real
    .map((message, index) => ({ message, index }))
    .sort((a, b) => timeOf(b.message) - timeOf(a.message) || b.index - a.index)
    .map(({ message }) => message);
  const newest = newestFirst[0];
  if (!newest) return null;

  if (isOwn(newest)) {
    // A notice that finally failed for a main recipient ends the wait. One for
    // a copy recipient, or without the failure header, leaves it as it is.
    const failed = unbinned.some(
      (message) =>
        getAutomaticKind(message) === "failed-delivery" &&
        timeOf(message) >= timeOf(newest) &&
        failedNoticeNamesRecipient({ notice: message, sent: newest }),
    );
    return failed ? null : { message: newest, fromOthers: false };
  }

  // Someone else wrote last: an answer, unless it is the mail we track (a promise).
  if (newest.id === trackedMessageId)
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

const STORAGE_PREFIX = "compose:reply-sender:";

const senders = new Map<string, string>();

/**
 * The mailbox a reply is being written from once the user moved it away from
 * the mailbox that received the email. Kept in memory and in the tab's session
 * storage so Undo, closing and opening the reply again, Pop out and a reload
 * all open the same letter.
 */
export function getReplySender(key: string): string | undefined {
  const known = senders.get(key);
  if (known) return known;
  try {
    return window.sessionStorage.getItem(STORAGE_PREFIX + key) ?? undefined;
  } catch {
    return;
  }
}

export function setReplySender(key: string, emailAccountId: string) {
  senders.set(key, emailAccountId);
  try {
    window.sessionStorage.setItem(STORAGE_PREFIX + key, emailAccountId);
  } catch {
    // Without session storage the sender is still kept until the page unloads.
  }
}

export function clearReplySender(key: string) {
  senders.delete(key);
  try {
    window.sessionStorage.removeItem(STORAGE_PREFIX + key);
  } catch {
    // Nothing stored to clear.
  }
}

export function getReplySenderKey(
  routeAccountId: string,
  draftSessionId: string,
) {
  return `${routeAccountId}:${draftSessionId}`;
}

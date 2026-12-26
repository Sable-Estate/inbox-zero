/**
 * A reload of one mailbox may only name a mailbox that belongs to the person:
 * the accounts come from the signed-in user, never from the request.
 */
export function pickRequestedAccount<T extends { id: string }>(
  ownAccounts: T[],
  requestedId: string | null,
): { ok: true; accounts: T[] } | { ok: false } {
  if (!requestedId) return { ok: true, accounts: ownAccounts };
  const account = ownAccounts.find((item) => item.id === requestedId);
  return account ? { ok: true, accounts: [account] } : { ok: false };
}

export const NOT_YOUR_MAILBOX = { error: "Mailbox not found" };

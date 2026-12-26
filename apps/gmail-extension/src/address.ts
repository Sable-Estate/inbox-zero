const REQUEST_LIMIT_MS = 3000;

/**
 * Asks our server for a picture address with the person's own sign-in (the
 * session cookie goes along because the origin is in host_permissions). The
 * answer is an address on our origin or null; every failure is null.
 */
export async function requestPictureAddress({
  origin,
  mailbox,
  fetchFn = fetch,
}: {
  origin: string;
  mailbox: string;
  fetchFn?: typeof fetch;
}): Promise<string | null> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_LIMIT_MS);
  try {
    const response = await fetchFn(`${origin}/api/mail-add-ins/gmail/token`, {
      method: "POST",
      credentials: "include",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ emailAddress: mailbox }),
      signal: controller.signal,
    });
    if (response.status !== 200) return null;
    const address = (await response.text()).trim();
    return address.startsWith(`${origin}/t/`) &&
      /^[A-Za-z0-9:/._-]+$/.test(address)
      ? address
      : null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

// Google renumbers accounts after a sign-out, so an entry is used for a short
// time only.
const MEMORY_MS = 2 * 60 * 1000;

/**
 * The mailbox each account number in Gmail's address is known to have. Only a
 * main page that reports a mailbox sets an entry (and replaces an older one).
 * A pop-out window only looks it up, and gets nothing once the entry is older
 * than two minutes: its title may be the subject of a mail, so nothing it says
 * is taken.
 */
export function createMailboxMemory() {
  const known = new Map<string, { mailbox: string; at: number }>();
  return (
    {
      mailbox,
      account,
      popOut,
    }: {
      mailbox: string | null;
      account: string | null;
      popOut: boolean;
    },
    now = Date.now(),
  ) => {
    if (popOut) {
      const entry = account ? known.get(account) : undefined;
      return entry && now - entry.at <= MEMORY_MS ? entry.mailbox : null;
    }
    if (account && mailbox) known.set(account, { mailbox, at: now });
    return mailbox;
  };
}

import {
  hashSessionToken,
  getSessionTokenFromCookieValue,
} from "@/utils/devices/session-hash";
import { SIGNED_OUT_ELSEWHERE_COOKIE } from "@/utils/config";
import prisma from "@/utils/prisma";

type CookieLike = { name: string; value: string };

const LOGIN_LOOKUP_LIMIT_MS = 2000;

// A device whose session was ended from the Devices page must also lose its
// local copy of the mail (/logout). A session that only ran out goes to /login
// so nobody loses an unsent reply.
export async function wasSignedOutElsewhere(cookies: CookieLike[]) {
  return (await findSignedOutSessionHash(cookies)) !== null;
}

// The marker holds the one-way hash of the session it was set for, so it is
// believed only while the present session cookie is that session, or there is
// none. A new sign-in on the same device is never ended by an old marker.
export async function findSignedOutSessionHash(cookies: CookieLike[]) {
  const marker = cookies.find(
    (cookie) => cookie.name === SIGNED_OUT_ELSEWHERE_COOKIE,
  )?.value;
  const sessionCookie = cookies.find((cookie) =>
    cookie.name.endsWith("session_token"),
  );
  const token = getSessionTokenFromCookieValue(sessionCookie?.value);
  const presentHash = token ? hashSessionToken(token) : null;

  if (marker && (!presentHash || marker === presentHash)) return marker;
  if (!presentHash) return null;

  const row = await prisma.signInLog.findFirst({
    where: { sessionHash: presentHash, event: "SIGNED_OUT_ELSEWHERE" },
    select: { id: true },
  });
  return row ? presentHash : null;
}

// The login page must always show its form: a slow or unreachable database
// answers "no".
export async function wasSignedOutElsewhereQuickly(cookies: CookieLike[]) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<false>((resolve) => {
    timer = setTimeout(() => resolve(false), LOGIN_LOOKUP_LIMIT_MS);
  });
  try {
    return await Promise.race([
      wasSignedOutElsewhere(cookies).catch(() => false),
      timeout,
    ]);
  } finally {
    clearTimeout(timer);
  }
}

export async function getSignedOutRedirect(cookies: CookieLike[]) {
  try {
    return (await wasSignedOutElsewhere(cookies)) ? "/logout" : "/login";
  } catch {
    return "/login";
  }
}

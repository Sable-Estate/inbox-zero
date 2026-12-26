import {
  hashSessionToken,
  getSessionTokenFromCookieValue,
} from "@/utils/devices/session-hash";
import { SIGNED_OUT_ELSEWHERE_COOKIE } from "@/utils/config";
import prisma from "@/utils/prisma";

type CookieLike = { name: string; value: string };

// A device whose session was ended from the Devices page must also lose its
// local copy of the mail (/logout). A session that only ran out goes to /login
// so nobody loses an unsent reply.
export async function wasSignedOutElsewhere(cookies: CookieLike[]) {
  if (cookies.some((cookie) => cookie.name === SIGNED_OUT_ELSEWHERE_COOKIE)) {
    return true;
  }
  const sessionCookie = cookies.find((cookie) =>
    cookie.name.endsWith("session_token"),
  );
  const token = getSessionTokenFromCookieValue(sessionCookie?.value);
  if (!token) return false;

  const row = await prisma.signInLog.findFirst({
    where: {
      sessionHash: hashSessionToken(token),
      event: "SIGNED_OUT_ELSEWHERE",
    },
    select: { id: true },
  });
  return row !== null;
}

export async function getSignedOutRedirect(cookies: CookieLike[]) {
  try {
    return (await wasSignedOutElsewhere(cookies)) ? "/logout" : "/login";
  } catch {
    return "/login";
  }
}

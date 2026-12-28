import { headers } from "next/headers";
import { NextResponse } from "next/server";
import { env } from "@/env";
import { auth } from "@/utils/auth";
import { withError } from "@/utils/middleware";
import { createRavenCode } from "@/utils/raven/sso-code";

const PARAM_REGEX = /^[A-Za-z0-9_-]{43}$/u;

// The browser hand-off from Raven: a signed-in person goes straight back to
// Raven with a one-time code; anyone else signs in here first and keeps the
// whole query through the login flow.
export const GET = withError("raven/continue", async (request) => {
  if (!env.RAVEN_SSO_SECRET || !env.RAVEN_URL) {
    return new NextResponse(null, { status: 404 });
  }

  const url = new URL(request.url);
  const states = url.searchParams.getAll("state");
  const challenges = url.searchParams.getAll("code_challenge");
  if (
    states.length !== 1 ||
    challenges.length !== 1 ||
    !PARAM_REGEX.test(states[0]) ||
    !PARAM_REGEX.test(challenges[0])
  ) {
    return new NextResponse("Bad request", { status: 400 });
  }
  const state = states[0];
  const codeChallenge = challenges[0];

  // Straight from the database: a cookie copy up to 60 seconds old would send
  // an ended session back here in a loop.
  const session = await auth(await headers(), { writeCookies: false });
  if (!session?.user || !session.session?.id) {
    const login = new URL("/login", env.NEXT_PUBLIC_BASE_URL);
    login.searchParams.set("next", `${url.pathname}${url.search}`);
    return NextResponse.redirect(login, 302);
  }

  const callback = (params: Record<string, string>) => {
    const target = new URL("/signin/elite/callback", env.RAVEN_URL);
    for (const [key, value] of Object.entries(params)) {
      target.searchParams.set(key, value);
    }
    const response = NextResponse.redirect(target, 303);
    response.headers.set("Cache-Control", "no-store");
    return response;
  };

  // driveLinkEndedAt is a Raven Drive mark only; it never stops the hand-off.
  if (session.user.scimAccessDisabled || session.user.emailVerified !== true) {
    return callback({ error: "unavailable", state });
  }

  let code: string;
  try {
    code = await createRavenCode({
      userId: session.user.id,
      sessionId: session.session.id,
      codeChallenge,
    });
  } catch {
    return callback({ error: "unavailable", state });
  }
  return callback({ code, state });
});

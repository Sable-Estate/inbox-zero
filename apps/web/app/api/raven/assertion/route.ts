import { NextResponse } from "next/server";
import { env } from "@/env";
import prisma from "@/utils/prisma";
import { betterAuthConfig } from "@/utils/auth";
import { withAuth } from "@/utils/middleware";
import {
  createRavenAssertion,
  toSharedPerson,
} from "@/utils/raven/sso-assertion";

export type RavenAssertionResponse = {
  assertion: string;
  person: ReturnType<typeof toSharedPerson>;
};

// Held off until the owner sets RAVEN_SSO_SECRET (see docs/raven-single-sign-in.md).
export const GET = withAuth("raven/assertion", async (request) => {
  const secret = env.RAVEN_SSO_SECRET;
  if (!secret) {
    return NextResponse.json(
      { error: "Raven sign-in is not enabled" },
      { status: 404 },
    );
  }

  // withAuth's request.auth has no session id; sid must be the Session.id.
  const session = await betterAuthConfig.api.getSession({
    headers: request.headers,
  });
  if (!session?.session.id) {
    return NextResponse.json({ error: "Not signed in" }, { status: 401 });
  }

  const user = await prisma.user.findUnique({
    where: { id: request.auth.userId },
    select: { id: true, email: true, name: true, emailVerified: true },
  });
  if (!user) {
    return NextResponse.json({ error: "User not found" }, { status: 404 });
  }
  if (user.emailVerified !== true) {
    return NextResponse.json(
      { error: "Verify your email address before signing in to Raven" },
      { status: 403 },
    );
  }

  return NextResponse.json({
    assertion: createRavenAssertion({
      user,
      sid: session.session.id,
      secret,
    }),
    person: toSharedPerson(user),
  } satisfies RavenAssertionResponse);
});

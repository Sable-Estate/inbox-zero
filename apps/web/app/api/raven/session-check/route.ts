import { NextResponse } from "next/server";
import { z } from "zod";
import { env } from "@/env";
import prisma from "@/utils/prisma";
import { withError } from "@/utils/middleware";
import { verifyRavenAssertion } from "@/utils/raven/sso-assertion";

const bodySchema = z.object({ assertion: z.string().min(1) });

export type RavenSessionCheckResponse = { active: boolean };

// No user cookie: the HMAC is the proof. It is verified (constant-time) before
// any database read, so this cannot be used to probe whether a session id is live.
export const POST = withError("raven/session-check", async (request) => {
  const secret = env.RAVEN_SSO_SECRET;
  if (!secret) {
    return NextResponse.json(
      { error: "Raven sign-in is not enabled" },
      { status: 404 },
    );
  }

  const body = bodySchema.safeParse(await request.json().catch(() => null));
  if (!body.success) {
    return NextResponse.json({ error: "Invalid request" }, { status: 400 });
  }

  const person = verifyRavenAssertion({
    token: body.data.assertion,
    secret,
    ignoreExpiry: true,
  });
  if (!person) {
    return NextResponse.json({ error: "Invalid assertion" }, { status: 401 });
  }

  const session = await prisma.session.findFirst({
    where: {
      id: person.sid,
      userId: person.personId,
      expires: { gt: new Date() },
    },
    select: { id: true },
  });

  return NextResponse.json({
    active: !!session,
  } satisfies RavenSessionCheckResponse);
});

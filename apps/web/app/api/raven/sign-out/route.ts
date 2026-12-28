import { NextResponse } from "next/server";
import { z } from "zod";
import { env } from "@/env";
import { endSessions, endedSessionSelect } from "@/utils/devices/sessions";
import { withError } from "@/utils/middleware";
import prisma from "@/utils/prisma";
import { verifyRavenAssertion } from "@/utils/raven/sso-assertion";
import { readSignedRavenBody } from "@/utils/raven/sso-request";

const bodySchema = z.object({ assertion: z.string().min(1) });

export type RavenSignOutResponse = { signedOut: true };

const invalid = () => NextResponse.json({ error: "invalid" }, { status: 400 });

// Signing out in Raven ends the Elite session behind the assertion, even when
// the assertion itself has expired. Only that session, never another.
export const POST = withError("raven/sign-out", async (request) => {
  const secret = env.RAVEN_SSO_SECRET;
  if (!secret || !env.RAVEN_URL) {
    return NextResponse.json(
      { error: "Raven sign-in is not enabled" },
      { status: 404 },
    );
  }

  try {
    const raw = await readSignedRavenBody(request, secret);
    if (!raw) return invalid();
    const body = bodySchema.safeParse(JSON.parse(raw));
    if (!body.success) return invalid();

    const person = verifyRavenAssertion({
      token: body.data.assertion,
      secret,
      ignoreExpiry: true,
    });
    if (!person) return invalid();

    const session = await prisma.session.findFirst({
      where: {
        id: person.sid,
        userId: person.personId,
        expires: { gt: new Date() },
      },
      select: endedSessionSelect,
    });
    // Already ended or run out: answer the same and write nothing, so that
    // browser keeps its unsent replies.
    if (session) {
      await endSessions({ userId: person.personId, sessions: [session] });
    }
    return NextResponse.json({
      signedOut: true,
    } satisfies RavenSignOutResponse);
  } catch {
    return invalid();
  }
});

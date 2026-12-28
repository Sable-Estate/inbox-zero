import { NextResponse } from "next/server";
import { z } from "zod";
import { env } from "@/env";
import { assertEmailOtpSession } from "@/utils/auth/email-otp";
import { assertScimUserActive } from "@/utils/auth/scim";
import { withError } from "@/utils/middleware";
import prisma from "@/utils/prisma";
import { createRavenAssertion } from "@/utils/raven/sso-assertion";
import { consumeRavenCode } from "@/utils/raven/sso-code";
import { getRavenIdentities } from "@/utils/raven/sso-identities";
import { readSignedRavenBody } from "@/utils/raven/sso-request";

const bodySchema = z.object({ code: z.string(), code_verifier: z.string() });

export type RavenTokenResponse = { assertion: string };

const invalid = () => NextResponse.json({ error: "invalid" }, { status: 400 });

// Raven's server exchanges the one-time code for an assertion. Every refusal
// answers the same 400, so nothing here probes whether a code or session exists.
export const POST = withError("raven/token", async (request) => {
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

    const consumed = await consumeRavenCode({
      code: body.data.code,
      codeVerifier: body.data.code_verifier,
    });
    if (!consumed) return invalid();

    const session = await prisma.session.findFirst({
      where: {
        id: consumed.sessionId,
        userId: consumed.userId,
        expires: { gt: new Date() },
      },
      select: {
        id: true,
        userId: true,
        emailOtp: true,
        emailOtpVersion: true,
        user: {
          select: { id: true, email: true, name: true, emailVerified: true },
        },
      },
    });
    if (session?.user.emailVerified !== true) return invalid();

    await assertScimUserActive(session.userId);
    if (session.emailOtp) await assertEmailOtpSession(session);

    const identities = await getRavenIdentities(
      session.userId,
      session.user.email,
    );
    return NextResponse.json({
      assertion: createRavenAssertion({
        user: session.user,
        sid: session.id,
        secret,
        identities,
      }),
    } satisfies RavenTokenResponse);
  } catch {
    return invalid();
  }
});

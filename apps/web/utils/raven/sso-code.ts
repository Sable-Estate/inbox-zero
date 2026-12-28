import { createHmac, randomBytes } from "node:crypto";
import { z } from "zod";
import { env } from "@/env";
import { secureCompare } from "@/utils/crypto-compare";
import {
  getMobileAuthCodeChallenge,
  mobileAuthCodeChallengeSchema,
  mobileAuthCodeVerifierSchema,
} from "@/utils/mobile-auth/pkce";
import prisma from "@/utils/prisma";

const RAVEN_CODE_TTL_MS = 60 * 1000;
const RAVEN_CODE_PREFIX = "raven-code:";
const RAVEN_CODE_REGEX = /^[A-Za-z0-9_-]{43}$/u;

const recordSchema = z.object({
  userId: z.string().min(1),
  sessionId: z.string().min(1),
  codeChallenge: mobileAuthCodeChallengeSchema,
});

// 32 random bytes are exactly 43 base64url characters, the agreed code form.
export async function createRavenCode(input: {
  userId: string;
  sessionId: string;
  codeChallenge: string;
}): Promise<string> {
  const data = recordSchema.parse(input);
  const code = randomBytes(32).toString("base64url");
  await prisma.verificationToken.deleteMany({
    where: {
      identifier: { startsWith: RAVEN_CODE_PREFIX },
      expires: { lte: new Date() },
    },
  });
  await prisma.verificationToken.create({
    data: {
      token: hashCode(code),
      identifier: `${RAVEN_CODE_PREFIX}${JSON.stringify(data)}`,
      expires: new Date(Date.now() + RAVEN_CODE_TTL_MS),
    },
  });
  return code;
}

// One conditional delete decides the winner, so two tries at once give one
// answer. The code itself is never stored, only its HMAC.
export async function consumeRavenCode(input: {
  code: string;
  codeVerifier: string;
}): Promise<{ userId: string; sessionId: string } | null> {
  if (!RAVEN_CODE_REGEX.test(input.code)) return null;
  if (!mobileAuthCodeVerifierSchema.safeParse(input.codeVerifier).success)
    return null;

  const token = hashCode(input.code);
  const record = await prisma.verificationToken.findUnique({
    where: { token },
  });
  const data = parseRecord(record?.identifier);
  if (!record || !data) return null;
  if (record.expires <= new Date()) return null;
  if (
    !secureCompare(
      getMobileAuthCodeChallenge(input.codeVerifier),
      data.codeChallenge,
    )
  )
    return null;

  const deleted = await prisma.verificationToken.deleteMany({
    where: {
      token,
      identifier: record.identifier,
      expires: { gt: new Date() },
    },
  });
  if (deleted.count !== 1) return null;
  return { userId: data.userId, sessionId: data.sessionId };
}

function parseRecord(value: string | undefined) {
  if (!value?.startsWith(RAVEN_CODE_PREFIX)) return null;
  try {
    const parsed = recordSchema.safeParse(
      JSON.parse(value.slice(RAVEN_CODE_PREFIX.length)),
    );
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

function hashCode(code: string): string {
  const secret = env.AUTH_SECRET || env.NEXTAUTH_SECRET;
  if (!secret) throw new Error("Auth secret is required");
  return createHmac("sha256", secret)
    .update(`${RAVEN_CODE_PREFIX}${code}`)
    .digest("base64url");
}

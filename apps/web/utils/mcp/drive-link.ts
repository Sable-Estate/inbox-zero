import { decodeJwt } from "jose";
import { env } from "@/env";
import type { Prisma } from "@/generated/prisma/client";
import prisma from "@/utils/prisma";

/**
 * Ends everything a person holds outside the app (sessions, connector grants
 * and tokens, API keys) and marks their Raven Drive link as ended, in one
 * transaction. Their mailbox links and account stay.
 */
export async function endPersonAccess(
  userId: string,
  extra: Prisma.PrismaPromise<unknown>[] = [],
) {
  await prisma.$transaction([
    ...extra,
    prisma.session.deleteMany({ where: { userId } }),
    prisma.oauthConsent.deleteMany({ where: { userId } }),
    prisma.oauthRefreshToken.deleteMany({ where: { userId } }),
    prisma.oauthAccessToken.deleteMany({ where: { userId } }),
    prisma.apiKey.deleteMany({ where: { userId } }),
    prisma.user.update({
      where: { id: userId },
      data: { driveLinkEndedAt: new Date() },
    }),
  ]);
}

export async function restorePersonAccess(userId: string) {
  await prisma.user.update({
    where: { id: userId },
    data: { driveLinkEndedAt: null },
  });
}

export async function assertDriveLinkActive(userId: string) {
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: { driveLinkEndedAt: true, scimAccessDisabled: true },
  });
  if (user?.driveLinkEndedAt || user?.scimAccessDisabled)
    throw new Error(
      "Raven Drive is not available for this person. Ask an admin to add them back.",
    );
}

/**
 * Whether the person's sign-in provider vouches for this mailbox address, so a
 * first match by address in Raven Drive can be trusted. Uses only data already
 * stored at sign-in; no extra provider call.
 */
export async function isDriveAddressVerified({
  userId,
  email,
}: {
  userId: string;
  email: string;
}) {
  const accounts = await prisma.account.findMany({
    where: { userId, emailAccount: { email: email.trim().toLowerCase() } },
    select: { provider: true, id_token: true },
  });
  for (const account of accounts) {
    const claims = readClaims(account.id_token);
    if (!claims) continue;
    if (account.provider === "google" && claims.email_verified === true)
      return true;
    if (
      account.provider === "microsoft" &&
      env.MICROSOFT_TENANT_ID !== "common" &&
      claims.tid === env.MICROSOFT_TENANT_ID
    )
      return true;
  }
  return hasProvedAddressByCode({ userId, email });
}

// Our own email sign-in code proves the person reads this address.
async function hasProvedAddressByCode({
  userId,
  email,
}: {
  userId: string;
  email: string;
}) {
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: {
      email: true,
      emailVerified: true,
      sessions: { where: { emailOtp: true }, select: { id: true }, take: 1 },
    },
  });
  return (
    !!user?.emailVerified &&
    user.email.trim().toLowerCase() === email.trim().toLowerCase() &&
    user.sessions.length > 0
  );
}

function readClaims(idToken: string | null) {
  if (!idToken) return null;
  try {
    return decodeJwt(idToken) as { email_verified?: boolean; tid?: string };
  } catch {
    return null;
  }
}

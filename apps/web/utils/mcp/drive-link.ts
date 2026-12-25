import { decodeJwt } from "jose";
import { env } from "@/env";
import type { Prisma } from "@/generated/prisma/client";
import prisma from "@/utils/prisma";

/**
 * Ends everything a person holds outside the app (sessions, connector grants
 * and tokens, API keys) in one transaction. Their mailbox links, account and
 * Raven Drive mark stay as they are.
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
  ]);
}

/**
 * Works the Raven Drive mark out from the memberships as they are now saved:
 * `driveLinkEndedAt` is set when no organisation has the person and cleared
 * when one does. Call it once a membership change is saved, and nowhere else,
 * so that being disabled and re-enabled leaves the mark alone.
 */
export async function syncDriveLinkToMemberships(userId: string) {
  const memberships = await prisma.member.count({
    where: { emailAccount: { userId } },
  });
  await prisma.user.update({
    where: { id: userId },
    data: { driveLinkEndedAt: memberships === 0 ? new Date() : null },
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

type DriveMatch = { ok: true } | { ok: false; reason: string };

/**
 * The one check that decides whether a Raven Drive account found by address
 * may become this person's: the address is verified for them, nobody else
 * holds that account id, and the address is not another person's sign-in
 * address or only mailbox.
 */
export async function checkDriveAccountMatch({
  userId,
  email,
  pdsUserId,
}: {
  userId: string;
  email: string;
  pdsUserId: string;
}): Promise<DriveMatch> {
  const address = email.trim().toLowerCase();
  if (!(await isDriveAddressVerified({ userId, email: address })))
    return { ok: false, reason: "address not verified for this person" };

  const holder = await prisma.user.findFirst({
    where: { pdsUserId, id: { not: userId } },
    select: { id: true },
  });
  if (holder)
    return { ok: false, reason: "drive account held by someone else" };

  const owner = await prisma.user.findFirst({
    where: {
      id: { not: userId },
      OR: [
        { email: { equals: address, mode: "insensitive" } },
        {
          emailAccounts: {
            every: { email: { equals: address, mode: "insensitive" } },
            some: {},
          },
        },
      ],
    },
    select: { id: true },
  });
  if (owner) return { ok: false, reason: "address belongs to another person" };
  return { ok: true };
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
    where: {
      userId,
      emailAccount: {
        email: { equals: email.trim().toLowerCase(), mode: "insensitive" },
      },
    },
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

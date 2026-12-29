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
 * The statements that write the Raven Drive mark from the memberships as they
 * are saved: a lock on the person's row, then one update that reads the
 * memberships itself, so `driveLinkEndedAt` is null when an organisation has
 * the person and otherwise the date the mark already has or now. Put them in
 * the transaction that saves the membership change, after it, so two changes at
 * the same moment end with the mark that fits the memberships that are saved,
 * and so being disabled and re-enabled leaves the mark alone.
 */
export function syncDriveLinkToMemberships(userId: string) {
  return [
    prisma.$queryRaw`SELECT id FROM "User" WHERE id = ${userId} FOR UPDATE`,
    prisma.$executeRaw`
      UPDATE "User"
      SET "updatedAt" = NOW(),
          "driveLinkEndedAt" = CASE
            WHEN EXISTS (
              SELECT 1
              FROM "Member"
              JOIN "EmailAccount" ON "EmailAccount".id = "Member"."emailAccountId"
              WHERE "EmailAccount"."userId" = "User".id
            )
            THEN NULL
            ELSE COALESCE("User"."driveLinkEndedAt", NOW())
          END
      WHERE id = ${userId}
    `,
  ] satisfies Prisma.PrismaPromise<unknown>[];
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

  const conflict = await findDriveOwnershipConflict({
    userId,
    address,
    pdsUserId,
  });
  if (conflict) return { ok: false, reason: conflict };
  return { ok: true };
}

/** Why the drive account or its address belongs to someone else, if it does. */
export async function findDriveOwnershipConflict({
  userId,
  address,
  pdsUserId,
}: {
  userId: string;
  address: string;
  pdsUserId: string;
}) {
  const holder = await prisma.user.findFirst({
    where: { pdsUserId, id: { not: userId } },
    select: { id: true },
  });
  if (holder) return "drive account held by someone else";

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
  if (owner) return "address belongs to another person";
  return null;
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

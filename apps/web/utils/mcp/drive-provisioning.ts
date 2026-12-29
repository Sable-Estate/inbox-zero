import { captureException } from "@/utils/error";
import type { Logger } from "@/utils/logger";
import {
  checkDriveAccountMatch,
  findDriveOwnershipConflict,
  isDriveAddressVerified,
} from "@/utils/mcp/drive-link";
import {
  driveEmailFor,
  ensureUserSpace,
  getPdsConfig,
  type PdsConfig,
  pdsCall,
} from "@/utils/mcp/pds";
import prisma from "@/utils/prisma";
import { canUseSharedDriveKey } from "@/utils/mcp/save-to-drive";

const localLocks = new Map<string, Promise<unknown>>();

export async function provisionDriveForUser({
  userId,
  fetchFn = fetch,
  logger,
  linkOnly = false,
}: {
  userId: string;
  fetchFn?: typeof fetch;
  logger: Logger;
  linkOnly?: boolean;
}) {
  const previous = localLocks.get(userId) ?? Promise.resolve();
  const run = previous.then(() =>
    provisionDrive({ userId, fetchFn, logger, linkOnly }),
  );
  localLocks.set(userId, run);
  try {
    return await run;
  } finally {
    if (localLocks.get(userId) === run) localLocks.delete(userId);
  }
}

export async function provisionMissingDrives({
  fetchFn = fetch,
  logger,
  deadline = Date.now() + 60_000,
}: {
  fetchFn?: typeof fetch;
  logger: Logger;
  deadline?: number;
}) {
  const people = await prisma.user.findMany({
    where: {
      ravenDriveEnabled: true,
      pdsUserId: null,
      driveLinkEndedAt: null,
      OR: [
        { driveProvisioningAttemptedAt: null },
        {
          driveProvisioningAttemptedAt: {
            lt: new Date(Date.now() - 86_400_000),
          },
        },
      ],
      emailAccounts: { some: {} },
    },
    select: { id: true },
    orderBy: { driveProvisioningAttemptedAt: { sort: "asc", nulls: "first" } },
    take: 50,
  });
  const results = { attempted: 0, ready: 0, failed: 0 };
  for (const person of people) {
    if (Date.now() >= deadline) break;
    results.attempted += 1;
    const result = await provisionDriveForUser({
      userId: person.id,
      fetchFn,
      logger,
      linkOnly: true,
    });
    if (result.status === "ready") results.ready += 1;
    if (result.status === "failed") results.failed += 1;
  }
  return results;
}

async function provisionDrive({
  userId,
  fetchFn,
  logger,
  linkOnly,
}: {
  userId: string;
  fetchFn: typeof fetch;
  logger: Logger;
  linkOnly: boolean;
}) {
  let claimed = false;
  try {
    const person = await prisma.user.findUnique({
      where: { id: userId },
      select: {
        email: true,
        ravenDriveEnabled: true,
        pdsUserId: true,
        driveLinkEndedAt: true,
        emailAccounts: {
          select: { email: true },
          orderBy: { createdAt: "asc" },
        },
      },
    });
    if (!person?.ravenDriveEnabled) return { status: "disabled" as const };
    if (person.driveLinkEndedAt || person.emailAccounts.length === 0)
      return { status: "no-organization" as const };
    const oldest = person.emailAccounts[0].email;
    const oldestOnSharedKey = canUseSharedDriveKey(oldest);
    if (oldestOnSharedKey && person.pdsUserId) {
      await prisma.user.updateMany({
        where: { id: userId },
        data: { driveProvisioningAttemptedAt: new Date() },
      });
      return { status: "shared-key" as const };
    }

    const claim = await prisma.user.updateMany({
      where: {
        id: userId,
        OR: [
          { driveProvisioningAt: null },
          { driveProvisioningAt: { lt: new Date(Date.now() - 10 * 60_000) } },
        ],
      },
      data: {
        driveProvisioningAt: new Date(),
        driveProvisioningAttemptedAt: new Date(),
      },
    });
    if (claim.count === 0) return { status: "already-provisioning" as const };
    claimed = true;

    const config = getPdsConfig();
    if (!config?.accessKeyId || !config.accessKeySecret)
      throw new Error("The Raven Drive admin key is not set up.");
    const adminConfig = { ...config, apiKey: undefined };
    let pdsUserId = person.pdsUserId;
    let driveId: string | undefined;

    if (!pdsUserId) {
      // Read after the claim, so someone who joined meanwhile may create.
      const mayCreate =
        !linkOnly ||
        (await prisma.emailAccount.count({
          where: { userId, members: { some: {} } },
        })) > 0;
      const found = await findExistingDrive({
        userId,
        mailboxes: person.emailAccounts.map((mailbox) => mailbox.email),
        adminConfig,
        fetchFn,
        logger,
      });
      if (found.link) {
        pdsUserId = found.link.pdsUserId;
        driveId = found.link.driveId;
        if (found.count > 1)
          logger.warn("Raven Drive: more than one drive for this person", {
            userId,
            count: found.count,
          });
      } else if (oldestOnSharedKey) {
        return { status: "shared-key" as const };
      } else if (!mayCreate) {
        return {
          status: found.refused
            ? ("unmatched" as const)
            : ("no-drive-yet" as const),
        };
      } else if (found.oldestRefused || found.hiddenLaterDrive) {
        return { status: "unmatched" as const };
      } else {
        if (found.oldestAccount) {
          pdsUserId = found.oldestAccount;
        } else {
          if (!(await isDriveAddressVerified({ userId, email: oldest }))) {
            logger.info("Raven Drive: address not verified for this person", {
              userId,
            });
            return { status: "unmatched" as const };
          }
          const driveEmail = driveEmailFor(oldest);
          const created = await pdsCall<{ user_id?: string }>(
            adminConfig,
            "/v2/user/create",
            { email: driveEmail, nick_name: person.email.split("@")[0] },
            fetchFn,
          );
          if (!created.user_id)
            throw new Error("Raven Drive did not create an account.");
          pdsUserId = created.user_id;
        }
      }
    }

    if (!driveId) {
      const space = await ensureUserSpace({
        config,
        email: oldest,
        storedUserId: pdsUserId,
        canMatchByAddress: async () => true,
        fetchFn,
      });
      driveId = space.driveId;
    }
    if (!person.pdsUserId) {
      // Switched off while the space was being made: store nothing, so the
      // drive stays hidden and a later "on" finds the space again.
      const current = await prisma.user.findUnique({
        where: { id: userId },
        select: { ravenDriveEnabled: true },
      });
      if (!current?.ravenDriveEnabled) return { status: "disabled" as const };
      await prisma.user.update({
        where: { id: userId },
        data: { pdsUserId },
      });
    }
    logger.info("Raven Drive is ready", { userId });
    return {
      status: "ready" as const,
      userId: pdsUserId,
      driveId,
    };
  } catch (error) {
    logger.error("Raven Drive provisioning failed; a later sweep will retry", {
      userId,
      error,
    });
    captureException(error, {
      extra: { userId, location: "driveProvisioning" },
    });
    return { status: "failed" as const };
  } finally {
    if (claimed)
      await prisma.user
        .updateMany({
          where: { id: userId },
          data: { driveProvisioningAt: null },
        })
        .catch((error) => {
          logger.warn("Raven Drive provisioning claim cleanup failed", {
            userId,
            error,
          });
        });
  }
}

/**
 * Looks through all of the person's mailboxes, oldest first, for a drive that
 * already exists. Creates nothing; a failed call throws and ends the attempt.
 */
async function findExistingDrive({
  userId,
  mailboxes,
  adminConfig,
  fetchFn,
  logger,
}: {
  userId: string;
  mailboxes: string[];
  adminConfig: PdsConfig;
  fetchFn: typeof fetch;
  logger: Logger;
}) {
  let link: { pdsUserId: string; driveId: string } | undefined;
  let count = 0;
  let refused = false;
  let oldestRefused = false;
  let hiddenLaterDrive = false;
  let oldestAccount: string | undefined;

  for (const [index, email] of mailboxes.entries()) {
    if (canUseSharedDriveKey(email)) continue;
    const driveEmail = driveEmailFor(email);
    const search = await pdsCall<{
      items?: { user_id: string; email?: string }[];
    }>(
      adminConfig,
      "/v2/user/search",
      { email: driveEmail, limit: 10 },
      fetchFn,
    );
    const match = (search.items ?? []).find(
      (user) => user.email?.trim().toLowerCase() === driveEmail,
    );
    if (!match) continue;

    const allowed = await checkDriveAccountMatch({
      userId,
      email,
      pdsUserId: match.user_id,
    });
    if (!allowed.ok) {
      logger.info("Raven Drive: account match refused", {
        userId,
        reason: allowed.reason,
      });
      refused = true;
      if (index === 0) oldestRefused = true;
      else if (!hiddenLaterDrive && !link) {
        hiddenLaterDrive = await isHiddenLaterDrive({
          userId,
          email,
          pdsUserId: match.user_id,
          adminConfig,
          fetchFn,
        });
      }
      continue;
    }
    if (index === 0) oldestAccount = match.user_id;
    const drives = await pdsCall<{ items?: { drive_id: string }[] }>(
      adminConfig,
      "/v2/drive/list",
      { owner: match.user_id, owner_type: "user", limit: 10 },
      fetchFn,
    );
    const driveId = drives.items?.[0]?.drive_id;
    if (!driveId) continue;
    count += 1;
    link ??= { pdsUserId: match.user_id, driveId };
  }
  return {
    link,
    count,
    refused,
    oldestRefused,
    hiddenLaterDrive,
    oldestAccount,
  };
}

// A later mailbox's drive that is not provably someone else's: making an empty
// one for the oldest mailbox would hide this person's files.
async function isHiddenLaterDrive({
  userId,
  email,
  pdsUserId,
  adminConfig,
  fetchFn,
}: {
  userId: string;
  email: string;
  pdsUserId: string;
  adminConfig: PdsConfig;
  fetchFn: typeof fetch;
}) {
  const drives = await pdsCall<{ items?: { drive_id: string }[] }>(
    adminConfig,
    "/v2/drive/list",
    { owner: pdsUserId, owner_type: "user", limit: 10 },
    fetchFn,
  );
  if (!drives.items?.[0]?.drive_id) return false;
  if (await isDriveAddressVerified({ userId, email })) return false;
  return !(await findDriveOwnershipConflict({
    userId,
    address: email.trim().toLowerCase(),
    pdsUserId,
  }));
}

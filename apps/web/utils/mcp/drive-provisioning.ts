import { captureException } from "@/utils/error";
import type { Logger } from "@/utils/logger";
import {
  checkDriveAccountMatch,
  isDriveAddressVerified,
} from "@/utils/mcp/drive-link";
import {
  driveEmailFor,
  ensureUserSpace,
  getPdsConfig,
  pdsCall,
} from "@/utils/mcp/pds";
import prisma from "@/utils/prisma";
import { canUseSharedDriveKey } from "@/utils/mcp/save-to-drive";

const localLocks = new Map<string, Promise<unknown>>();

export async function provisionDriveForUser({
  userId,
  fetchFn = fetch,
  logger,
}: {
  userId: string;
  fetchFn?: typeof fetch;
  logger: Logger;
}) {
  const previous = localLocks.get(userId) ?? Promise.resolve();
  const run = previous.then(() => provisionDrive({ userId, fetchFn, logger }));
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
      emailAccounts: { some: { members: { some: {} } } },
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
}: {
  userId: string;
  fetchFn: typeof fetch;
  logger: Logger;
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
          take: 1,
        },
      },
    });
    if (!person?.ravenDriveEnabled) return { status: "disabled" as const };
    if (person.driveLinkEndedAt || person.emailAccounts.length === 0)
      return { status: "no-organization" as const };
    if (canUseSharedDriveKey(person.emailAccounts[0].email)) {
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
    if (!config) throw new Error("Raven Drive is not configured.");
    const email = person.emailAccounts[0].email;
    const driveEmail = driveEmailFor(email);
    let pdsUserId = person.pdsUserId;

    if (!pdsUserId) {
      const found = await pdsCall<{
        items?: { user_id: string; email?: string }[];
      }>(config, "/v2/user/search", { email: driveEmail, limit: 10 }, fetchFn);
      const match = (found.items ?? []).find(
        (user) => user.email?.trim().toLowerCase() === driveEmail,
      );
      if (match) {
        const allowed = await checkDriveAccountMatch({
          userId,
          email,
          pdsUserId: match.user_id,
        });
        if (!allowed.ok) return { status: "unmatched" as const };
        pdsUserId = match.user_id;
      } else {
        if (!(await isDriveAddressVerified({ userId, email })))
          return { status: "unmatched" as const };
        const created = await pdsCall<{ user_id?: string }>(
          config,
          "/v2/user/create",
          { email: driveEmail, nick_name: person.email.split("@")[0] },
          fetchFn,
        );
        if (!created.user_id)
          throw new Error("Raven Drive did not create an account.");
        pdsUserId = created.user_id;
      }
    }

    const space = await ensureUserSpace({
      config,
      email,
      storedUserId: pdsUserId,
      canMatchByAddress: async (candidate) =>
        (
          await checkDriveAccountMatch({
            userId,
            email,
            pdsUserId: candidate,
          })
        ).ok,
      fetchFn,
    });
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
        data: { pdsUserId: space.userId },
      });
    }
    logger.info("Raven Drive is ready", { userId });
    return {
      status: "ready" as const,
      userId: space.userId,
      driveId: space.driveId,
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

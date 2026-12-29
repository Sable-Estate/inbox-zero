import { clearAccountDisconnectedErrorIfResolved } from "@/utils/error-messages";
import {
  readStoredLink,
  revokeInBackground,
} from "@/utils/crm/salesforce/link";
import prisma from "@/utils/prisma";
import { getPremiumTransferOperations } from "@/utils/user/merge-premium";
import type { Logger } from "@/utils/logger";
import { invalidateAccountValidation } from "@/utils/redis/account-validation";
import {
  assertPartialReassignSafe,
  prepareProjectsForMerge,
} from "@/utils/projects/merge";

interface MergeAccountOptions {
  email: string;
  logger: Logger;
  name: string | null;
  sourceAccountId: string;
  sourceUserId: string;
  targetUserId: string;
}

export async function mergeAccount({
  sourceAccountId,
  sourceUserId,
  targetUserId,
  email,
  name,
  logger,
}: MergeAccountOptions): Promise<"full_merge" | "partial_reassign"> {
  const sourceUserEmailAccounts = await prisma.emailAccount.findMany({
    where: { userId: sourceUserId },
    select: { id: true, email: true, accountId: true },
    orderBy: { createdAt: "asc" },
  });

  const sourceUser = await prisma.user.findUnique({
    where: { id: sourceUserId },
    select: { email: true },
  });
  const accountBeingMoved = sourceUserEmailAccounts.find(
    (account) => account.accountId === sourceAccountId,
  );

  if (!accountBeingMoved) {
    throw new Error("Source email account not found");
  }

  if (sourceUserEmailAccounts.length > 1) {
    logger.info(
      "Source user has multiple accounts, reassigning one and updating primary",
      {
        sourceUserId,
        emailAccountCount: sourceUserEmailAccounts.length,
      },
    );

    await assertPartialReassignSafe({
      sourceUserId,
      targetUserId,
      emailAccountId: accountBeingMoved.id,
    });

    const isPrimaryAccount = accountBeingMoved.email === sourceUser?.email;

    const accountUpdate = prisma.account.update({
      where: { id: sourceAccountId },
      data: { userId: targetUserId },
    });

    const emailAccountUpdate = prisma.emailAccount.update({
      where: { accountId: sourceAccountId },
      data: {
        userId: targetUserId,
        name,
        email,
      },
    });

    // The moved mailbox can bring a membership or a drive, so the next sweep
    // looks again instead of waiting out the day.
    const targetRetry = prisma.user.updateMany({
      where: { id: targetUserId },
      data: { driveProvisioningAttemptedAt: null },
    });

    if (isPrimaryAccount) {
      const newPrimaryAccount = sourceUserEmailAccounts.find(
        (acc) => acc.id !== accountBeingMoved.id,
      );
      if (newPrimaryAccount) {
        const userUpdate = prisma.user.update({
          where: { id: sourceUserId },
          data: { email: newPrimaryAccount.email },
        });
        await prisma.$transaction([
          accountUpdate,
          emailAccountUpdate,
          userUpdate,
          targetRetry,
        ]);
      } else {
        await prisma.$transaction([
          accountUpdate,
          emailAccountUpdate,
          targetRetry,
        ]);
      }
    } else {
      await prisma.$transaction([
        accountUpdate,
        emailAccountUpdate,
        targetRetry,
      ]);
    }
    await invalidateAccountValidation({
      userId: sourceUserId,
      emailAccountId: accountBeingMoved.id,
    });
    await clearAccountDisconnectedErrorIfResolved({
      userId: sourceUserId,
      logger,
    });
    return "partial_reassign";
  }

  const projectOperations = await prepareProjectsForMerge({
    sourceUserId,
    targetUserId,
  });

  const premiumOperations = await getPremiumTransferOperations({
    sourceUserId,
    targetUserId,
    logger,
  });

  // The source user's Salesforce link goes with the user; its token is revoked
  // afterwards.
  const salesforceLink = await readStoredLink(sourceUserId);

  await prisma.$transaction([
    // Foreign-key checks for new links must finish before the deletion check,
    // or wait until this transaction has committed.
    prisma.$queryRaw`SELECT id FROM "User" WHERE id = ${sourceUserId} FOR UPDATE`,
    ...premiumOperations,
    ...projectOperations,
    prisma.account.update({
      where: { id: sourceAccountId },
      data: { userId: targetUserId },
    }),
    prisma.emailAccount.update({
      where: { accountId: sourceAccountId },
      data: {
        userId: targetUserId,
        name,
        email,
      },
    }),
    // When both users saved the same reply, requestKey is unique per user, so
    // only one copy can stay: the surviving user's, unless only that one is
    // deleted.
    prisma.$executeRaw`
      DELETE FROM "SavedOutput" AS target
      USING "SavedOutput" AS source
      WHERE target."userId" = ${targetUserId}
        AND source."userId" = ${sourceUserId}
        AND target."requestKey" = source."requestKey"
        AND target."deletedAt" IS NOT NULL
        AND source."deletedAt" IS NULL`,
    prisma.$executeRaw`
      DELETE FROM "SavedOutput" AS source
      USING "SavedOutput" AS target
      WHERE source."userId" = ${sourceUserId}
        AND target."userId" = ${targetUserId}
        AND source."requestKey" = target."requestKey"`,
    // Move saved outputs to the surviving user before the old one is deleted.
    prisma.savedOutput.updateMany({
      where: { userId: sourceUserId },
      data: { userId: targetUserId },
    }),
    // The permanent sign-in history goes to the surviving user.
    prisma.signInLog.updateMany({
      where: { userId: sourceUserId },
      data: { userId: targetUserId },
    }),
    prisma.user.updateMany({
      where: { id: targetUserId },
      data: { driveProvisioningAttemptedAt: null },
    }),
    prisma.user.delete({
      where: {
        id: sourceUserId,
        accounts: { none: {} },
        emailAccounts: { none: {} },
      },
    }),
  ]);

  if (salesforceLink) revokeInBackground(salesforceLink);

  await invalidateAccountValidation({
    userId: sourceUserId,
    emailAccountId: accountBeingMoved.id,
  });

  return "full_merge";
}

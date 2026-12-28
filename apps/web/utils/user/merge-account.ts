import { clearAccountDisconnectedErrorIfResolved } from "@/utils/error-messages";
import { Prisma } from "@/generated/prisma/client";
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

    // Only the ids of the moved mailbox's rules go along; a rule deleted
    // before the move keeps its id with the old User.
    const refOperations = moveMailboxRuleRefs({
      sourceUserId,
      targetUserId,
      emailAccountId: accountBeingMoved.id,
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
          ...refOperations,
        ]);
      } else {
        await prisma.$transaction([
          accountUpdate,
          emailAccountUpdate,
          ...refOperations,
        ]);
      }
    } else {
      await prisma.$transaction([
        accountUpdate,
        emailAccountUpdate,
        ...refOperations,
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
    // Ids move with their things, before the duplicate copies go and before
    // the old User is deleted. Rows of deleted things move too.
    ...mergeRefRows({ sourceUserId, targetUserId }),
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

// In a partial move only the ids of the moved mailbox's rules go along. A
// rule deleted before the move is no longer in "Rule", so its id stays with
// the old User. A moved row whose id equals one the target already holds is
// dropped, and the job asks again.
function moveMailboxRuleRefs({
  sourceUserId,
  targetUserId,
  emailAccountId,
}: {
  sourceUserId: string;
  targetUserId: string;
  emailAccountId: string;
}) {
  const movedRules = Prisma.sql`(SELECT id FROM "Rule" WHERE "emailAccountId" = ${emailAccountId})`;
  return [
    prisma.$executeRaw`
      DELETE FROM "Ref" r
      WHERE r."userId" = ${sourceUserId}
        AND r.kind = 'rule'
        AND r."shortId" IS NOT NULL
        AND r."targetId" IN ${movedRules}
        AND EXISTS (
          SELECT 1 FROM "Ref" t
          WHERE t."userId" = ${targetUserId} AND t."shortId" = r."shortId"
        )`,
    prisma.$executeRaw`
      UPDATE "Ref" r SET "userId" = ${targetUserId}
      WHERE r."userId" = ${sourceUserId}
        AND r.kind = 'rule'
        AND r."targetId" IN ${movedRules}`,
  ];
}

// In a full merge every id moves with its thing, including rows of deleted
// things, before the old User is deleted. When both users saved the same
// reply, the dropped copy's ids become aliases of the copy that stays; if
// only the dropped copy had an id, the copy that stays takes it over as its
// own. Runs before the duplicate outputs are deleted, while both copies are
// still there to name the survivor.
function mergeRefRows({
  sourceUserId,
  targetUserId,
}: {
  sourceUserId: string;
  targetUserId: string;
}) {
  // The same survivor the SavedOutput deletes below keep: the source's live
  // copy when the target's is deleted, otherwise the target's.
  const dup = Prisma.sql`
    SELECT s.id AS source_id, t.id AS target_id,
      CASE WHEN t."deletedAt" IS NOT NULL AND s."deletedAt" IS NULL
        THEN s.id ELSE t.id END AS survivor_id,
      CASE WHEN t."deletedAt" IS NOT NULL AND s."deletedAt" IS NULL
        THEN t.id ELSE s.id END AS dropped_id
    FROM "SavedOutput" s
    JOIN "SavedOutput" t ON t."requestKey" = s."requestKey"
    WHERE s."userId" = ${sourceUserId} AND t."userId" = ${targetUserId}`;

  return [
    // First the rows without an id of both copies, or the take-over below
    // breaks the one-own-row-per-thing rule and the whole merge fails.
    prisma.$executeRaw`
      DELETE FROM "Ref" r
      USING (${dup}) d
      WHERE r.kind = 'output'
        AND r."shortId" IS NULL
        AND r."targetId" IN (d.source_id, d.target_id)`,
    // Only the dropped copy had an id: the copy that stays takes it over as
    // its own, not as an alias.
    prisma.$executeRaw`
      UPDATE "Ref" r
      SET "targetId" = d.survivor_id, "userId" = ${targetUserId}, "alias" = false
      FROM (${dup}) d
      WHERE r.kind = 'output'
        AND r."targetId" = d.dropped_id
        AND r."alias" = false
        AND r."shortId" IS NOT NULL
        AND NOT EXISTS (
          SELECT 1 FROM "Ref" s
          WHERE s.kind = 'output' AND s."targetId" = d.survivor_id
            AND s."alias" = false AND s."shortId" IS NOT NULL
        )`,
    // Every other id of the dropped copy becomes an alias of the copy that
    // stays, so both ids open it but only its own is shown.
    prisma.$executeRaw`
      UPDATE "Ref" r
      SET "targetId" = d.survivor_id, "userId" = ${targetUserId}, "alias" = true
      FROM (${dup}) d
      WHERE r.kind = 'output'
        AND r."targetId" = d.dropped_id
        AND r."shortId" IS NOT NULL`,
    // If two ids are equal, the moved row is dropped and the job asks again
    // (a moved alias is only dropped).
    prisma.$executeRaw`
      DELETE FROM "Ref" r
      WHERE r."userId" = ${sourceUserId}
        AND r."shortId" IS NOT NULL
        AND EXISTS (
          SELECT 1 FROM "Ref" t
          WHERE t."userId" = ${targetUserId} AND t."shortId" = r."shortId"
        )`,
    // All remaining rows move, including those of deleted things.
    prisma.$executeRaw`
      UPDATE "Ref" SET "userId" = ${targetUserId}
      WHERE "userId" = ${sourceUserId}`,
  ];
}

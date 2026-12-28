import { ScheduledActionStatus } from "@/generated/prisma/enums";
import type { EmailProvider } from "@/utils/email/types";
import type { Logger } from "@/utils/logger";
import prisma from "@/utils/prisma";

/**
 * Labels a message and automatically updates the database if a stale label ID was detected and fixed.
 *
 * This handles the case where labels/categories are deleted and recreated with new IDs:
 * - Tries to label with the provided ID
 * - If that fails and labelName is provided, falls back to looking up by name
 * - If the actual ID used differs from the stored ID, updates ALL Actions with that stale ID
 */
export async function labelMessageAndSync({
  provider,
  messageId,
  labelId,
  labelName,
  emailAccountId,
  logger: log,
}: {
  provider: EmailProvider;
  messageId: string;
  labelId: string;
  labelName: string | null;
  emailAccountId: string;
  logger: Logger;
}): Promise<void> {
  const logger = log.with({ labelId, labelName });

  const result = await provider.labelMessage({
    messageId,
    labelId,
    labelName,
  });

  // If we had to use fallback and got a different ID, update all Actions with the stale ID
  if (
    result.usedFallback &&
    result.actualLabelId &&
    result.actualLabelId !== labelId
  ) {
    logger.info("Detected stale label ID, updating all instances in database", {
      oldLabelId: labelId,
      newLabelId: result.actualLabelId,
    });

    try {
      // Waiting actions take the fresh id in the same write: for a rule action
      // with no label name the id is what identifies the label, and a waiting
      // action whose id no longer matches its rule action is cancelled.
      const [updateResult] = await prisma.$transaction([
        prisma.action.updateMany({
          where: {
            labelId,
            rule: { emailAccountId },
          },
          data: { labelId: result.actualLabelId },
        }),
        prisma.scheduledAction.updateMany({
          where: {
            labelId,
            emailAccountId,
            status: {
              in: [
                ScheduledActionStatus.PENDING,
                ScheduledActionStatus.EXECUTING,
              ],
            },
          },
          data: { labelId: result.actualLabelId },
        }),
      ]);

      logger.info("Updated stale label IDs across all actions", {
        newLabelId: result.actualLabelId,
        updatedCount: updateResult.count,
      });
    } catch (error) {
      // Don't fail the whole operation if DB update fails
      logger.error("Failed to update stale label IDs", {
        newLabelId: result.actualLabelId,
        error,
      });
    }
  }
}

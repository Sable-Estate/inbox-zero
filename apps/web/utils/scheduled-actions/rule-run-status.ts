import {
  ExecutedRuleStatus,
  ScheduledActionStatus,
} from "@/generated/prisma/enums";
import prisma from "@/utils/prisma";
import type { Logger } from "@/utils/logger";

export const RULE_DELETED_REASON =
  "Delayed action cancelled because its rule was deleted";
export const RULE_SWITCHED_OFF_REASON =
  "Delayed action cancelled because its rule was switched off";
export const ACTION_REMOVED_REASON =
  "Delayed action cancelled because the action was removed from its rule";
export const ACTION_CHANGED_REASON =
  "Delayed action cancelled because the action was changed";
export const SCHEDULED_ACTIONS_FAILED_REASON =
  "One or more scheduled actions failed";

/**
 * Check if all scheduled actions for an ExecutedRule are complete
 * and update the ExecutedRule status accordingly
 */
export async function checkAndCompleteExecutedRule(
  executedRuleId: string,
  log: Logger,
) {
  const pendingActions = await prisma.scheduledAction.count({
    where: {
      executedRuleId,
      status: {
        in: [ScheduledActionStatus.PENDING, ScheduledActionStatus.EXECUTING],
      },
    },
  });

  if (pendingActions === 0) {
    const failedActions = await prisma.scheduledAction.count({
      where: {
        executedRuleId,
        status: ScheduledActionStatus.FAILED,
      },
    });

    if (failedActions > 0) {
      await prisma.executedRule.update({
        where: { id: executedRuleId },
        data: {
          status: ExecutedRuleStatus.ERROR,
          reason: SCHEDULED_ACTIONS_FAILED_REASON,
        },
      });

      log.info("ExecutedRule errored - some scheduled actions failed", {
        executedRuleId,
        failedActions,
      });
    } else {
      await prisma.executedRule.update({
        where: { id: executedRuleId },
        data: { status: ExecutedRuleStatus.APPLIED },
      });

      log.info("Completed ExecutedRule - all scheduled actions finished", {
        executedRuleId,
      });
    }
  }
}

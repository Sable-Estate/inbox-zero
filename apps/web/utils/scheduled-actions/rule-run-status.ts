import {
  type ActionType,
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

/**
 * Check if all scheduled actions for an ExecutedRule are complete
 * and update the ExecutedRule status accordingly
 */
export async function checkAndCompleteExecutedRule(
  executedRuleId: string,
  log: Logger,
  cancelledReason?: string,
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
          reason: "One or more scheduled actions failed",
        },
      });

      log.info("ExecutedRule errored - some scheduled actions failed", {
        executedRuleId,
        failedActions,
      });
    } else {
      const onlyActionsCancelled =
        cancelledReason &&
        (await prisma.executedAction.count({ where: { executedRuleId } })) ===
          0;
      await prisma.executedRule.update({
        where: { id: executedRuleId },
        data: onlyActionsCancelled
          ? {
              status: ExecutedRuleStatus.SKIPPED,
              reason: cancelledReason,
            }
          : { status: ExecutedRuleStatus.APPLIED },
      });

      log.info("Completed ExecutedRule - all scheduled actions finished", {
        executedRuleId,
      });
    }
  }
}

type RuleState = {
  enabled: boolean;
  actions: { type: ActionType }[];
} | null;

export function getInactiveRuleReason(
  rule: RuleState,
  actionType: ActionType,
): string | null {
  if (!rule) return RULE_DELETED_REASON;
  if (!rule.enabled) return RULE_SWITCHED_OFF_REASON;
  if (!rule.actions.some((action) => action.type === actionType))
    return ACTION_REMOVED_REASON;
  return null;
}

export async function recordCancelledReason(
  executedRuleId: string,
  reason: string,
) {
  const executedRule = await prisma.executedRule.findUnique({
    where: { id: executedRuleId },
    select: { reason: true },
  });
  if (!executedRule || executedRule.reason?.includes(reason)) return;
  await prisma.executedRule.update({
    where: { id: executedRuleId },
    data: { reason: appendReason(executedRule.reason, reason) },
  });
}

function appendReason(existing: string | null, reason: string) {
  if (existing?.includes(reason)) return existing;
  return existing ? `${existing}\n${reason}` : reason;
}

import { ActionType, ScheduledActionStatus } from "@/generated/prisma/enums";
import type { Prisma } from "@/generated/prisma/client";
import prisma from "@/utils/prisma";
import { createScopedLogger, type Logger } from "@/utils/logger";
import {
  checkAndCompleteExecutedRule,
  getInactiveRuleReason,
  recordCancelledReason,
} from "@/utils/scheduled-actions/rule-run-status";

const defaultLogger = createScopedLogger("cancel-inactive-rule-actions");

/**
 * Runs a write that switches off, deletes or changes the actions of the rules
 * matched by `rules`, and in the same transaction cancels their waiting
 * actions that the write leaves without an active rule action. The rule runs
 * then get the reason in their history.
 */
export async function writeAndCancelInactiveRuleActions<
  T extends Prisma.PrismaPromise<unknown>[],
>({
  rules,
  write,
  logger = defaultLogger,
}: {
  rules: Prisma.RuleWhereInput;
  write: [...T];
  logger?: Logger;
}): Promise<{ [K in keyof T]: Awaited<T[K]> }> {
  const waiting = await prisma.scheduledAction.findMany({
    where: {
      status: ScheduledActionStatus.PENDING,
      executedRule: { rule: rules },
    },
    select: { id: true },
  });

  if (waiting.length === 0) {
    return (await prisma.$transaction(write)) as {
      [K in keyof T]: Awaited<T[K]>;
    };
  }

  const waitingIds = waiting.map((action) => action.id);
  const results = await prisma.$transaction([
    ...write,
    prisma.scheduledAction.updateMany({
      where: {
        id: { in: waitingIds },
        status: ScheduledActionStatus.PENDING,
        OR: inactiveRuleConditions(),
      },
      data: { status: ScheduledActionStatus.CANCELLED },
    }),
  ]);

  await recordCancelledRuleRuns(waitingIds, logger);

  return results.slice(0, write.length) as { [K in keyof T]: Awaited<T[K]> };
}

async function recordCancelledRuleRuns(
  scheduledActionIds: string[],
  logger: Logger,
) {
  const cancelled = await prisma.scheduledAction.findMany({
    where: {
      id: { in: scheduledActionIds },
      status: ScheduledActionStatus.CANCELLED,
    },
    select: {
      actionType: true,
      executedRuleId: true,
      executedRule: {
        select: {
          rule: {
            select: { enabled: true, actions: { select: { type: true } } },
          },
        },
      },
    },
  });

  const reasons = new Map<string, string>();
  for (const action of cancelled) {
    const reason = getInactiveRuleReason(
      action.executedRule.rule,
      action.actionType,
    );
    // Cancelled meanwhile for another reason, such as a newer run of the rule.
    if (!reason) continue;
    if (!reasons.has(action.executedRuleId))
      reasons.set(action.executedRuleId, reason);
  }

  for (const [executedRuleId, reason] of reasons) {
    const log = logger.with({ executedRuleId });
    try {
      await recordCancelledReason(executedRuleId, reason);
      await checkAndCompleteExecutedRule(executedRuleId, log, reason);
      log.info("Cancelled waiting actions of an inactive rule", { reason });
    } catch (error) {
      log.error("Failed to record cancelled waiting actions", { error });
    }
  }
}

// Matches a waiting action whose rule is gone, switched off, or no longer has
// an action of its type. Evaluated inside the transaction, after the write.
function inactiveRuleConditions(): Prisma.ScheduledActionWhereInput[] {
  return [
    { executedRule: { ruleId: null } },
    { executedRule: { rule: { enabled: false } } },
    ...Object.values(ActionType).map((type) => ({
      actionType: type,
      executedRule: { rule: { actions: { none: { type } } } },
    })),
  ];
}

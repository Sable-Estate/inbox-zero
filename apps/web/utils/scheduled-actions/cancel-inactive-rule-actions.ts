import { Prisma } from "@/generated/prisma/client";
import prisma from "@/utils/prisma";
import { createScopedLogger, type Logger } from "@/utils/logger";
import {
  ACTION_CHANGED_REASON,
  ACTION_REMOVED_REASON,
  RULE_DELETED_REASON,
  RULE_SWITCHED_OFF_REASON,
  SCHEDULED_ACTIONS_FAILED_REASON,
} from "@/utils/scheduled-actions/rule-run-status";

const defaultLogger = createScopedLogger("cancel-inactive-rule-actions");

/**
 * Runs a write that switches off, deletes or changes the actions of the rules
 * matched by `rules`, and in the same transaction cancels the waiting actions
 * it leaves without a matching rule action, with the reason and the rule
 * run's status. An action already being sent (EXECUTING) is left to the
 * executor's own check, which runs right before the send.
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
  const matched = await prisma.rule.findMany({
    where: rules,
    select: { id: true, emailAccountId: true },
  });

  if (matched.length === 0) {
    return (await prisma.$transaction(write)) as {
      [K in keyof T]: Awaited<T[K]>;
    };
  }

  const ruleIds = matched.map((rule) => rule.id);
  const emailAccountIds = [...new Set(matched.map((r) => r.emailAccountId))];
  // A deleted rule leaves its runs without a rule id, so those of the same
  // accounts are matched too: a run whose rule is gone never sends.
  const scope = Prisma.sql`
    sa.status = 'PENDING'
    AND (
      er."ruleId" = ANY(${ruleIds}::text[])
      OR (er."ruleId" IS NULL AND er."emailAccountId" = ANY(${emailAccountIds}::text[]))
    )`;

  const results = await prisma.$transaction([
    ...write,
    cancelInactiveRuleActions(scope),
  ]);

  const cancelledRuns = results.at(-1) as CancelledRun[];
  if (cancelledRuns.length > 0) {
    logger.info("Cancelled waiting actions of inactive rules", {
      executedRuleIds: cancelledRuns.map((run) => run.id),
    });
  }

  return results.slice(0, write.length) as { [K in keyof T]: Awaited<T[K]> };
}

/**
 * Cancels this action, waiting or claimed for sending, if its rule no longer
 * holds it. Returns whether it was cancelled.
 */
export async function cancelScheduledActionIfRuleInactive(
  scheduledActionId: string,
) {
  const cancelledRuns = await cancelInactiveRuleActions(Prisma.sql`
    sa.id = ${scheduledActionId}
    AND sa.status IN ('PENDING', 'EXECUTING')`);
  return cancelledRuns.length > 0;
}

/**
 * Cancels this action, waiting or claimed for sending, with the given reason,
 * in the same single statement as the inactive-rule cancel.
 */
export async function cancelScheduledActionWithReason(
  scheduledActionId: string,
  reason: string,
) {
  const cancelledRuns = await cancelAndRecordRunStatus(Prisma.sql`
    SELECT sa.id, 0 AS cause, ${reason}::text AS reason
    FROM "ScheduledAction" sa
    WHERE sa.id = ${scheduledActionId}
      AND sa.status IN ('PENDING', 'EXECUTING')`);
  return cancelledRuns.length > 0;
}

type CancelledRun = { id: string };

/**
 * A waiting action is inactive when its rule is gone or switched off, or when
 * no action of the rule has the same type and the same stored fields. A
 * `{{...}}` part of a rule action's field matches any text, since the stored
 * action holds what the AI wrote there. The name is what identifies a label
 * or folder: the app fills in and refreshes their ids by itself, so an id is
 * compared only when the rule action has no name.
 */
function cancelInactiveRuleActions(scope: Prisma.Sql) {
  return cancelAndRecordRunStatus(Prisma.sql`
    SELECT c.id, c.cause,
      CASE c.cause
        WHEN 1 THEN ${RULE_DELETED_REASON}::text
        WHEN 2 THEN ${RULE_SWITCHED_OFF_REASON}::text
        WHEN 3 THEN ${ACTION_REMOVED_REASON}::text
        ELSE ${ACTION_CHANGED_REASON}::text
      END AS reason
    FROM (
    SELECT sa.id,
      CASE
        WHEN r.id IS NULL THEN 1
        WHEN NOT r.enabled THEN 2
        WHEN NOT EXISTS (
          SELECT 1 FROM "Action" a
          WHERE a."ruleId" = r.id AND a.type = sa."actionType"
        ) THEN 3
        ELSE 4
      END AS cause
    FROM "ScheduledAction" sa
    JOIN "ExecutedRule" er ON er.id = sa."executedRuleId"
    LEFT JOIN "Rule" r ON r.id = er."ruleId"
    WHERE ${scope}
      AND (
        r.id IS NULL
        OR NOT r.enabled
        OR NOT EXISTS (
          SELECT 1 FROM "Action" a
          WHERE a."ruleId" = r.id
            AND a.type = sa."actionType"
            AND ${fieldMatches("label")}
            AND (NULLIF(a."label", '') IS NOT NULL OR ${fieldMatches("labelId")})
            AND ${fieldMatches("subject")}
            AND ${fieldMatches("content")}
            AND ${fieldMatches("to")}
            AND ${fieldMatches("cc")}
            AND ${fieldMatches("bcc")}
            AND ${fieldMatches("url")}
            AND ${fieldMatches("folderName")}
            AND (NULLIF(a."folderName", '') IS NOT NULL OR ${fieldMatches("folderId")})
            AND COALESCE(a."staticAttachments", 'null'::jsonb)
              = COALESCE(sa."staticAttachments", 'null'::jsonb)
        )
      )
    ) c`);
}

/**
 * One statement, so the cancel, the reason and the rule run's status land
 * together or not at all. `candidates` selects the actions to cancel as
 * (id, cause, reason); a run cancelled for several causes records the reason
 * of the lowest cause.
 */
function cancelAndRecordRunStatus(candidates: Prisma.Sql) {
  return prisma.$queryRaw<CancelledRun[]>`
    WITH candidates AS (${candidates}),
    cancelled AS (
      UPDATE "ScheduledAction" sa
      SET status = 'CANCELLED', "updatedAt" = now()
      FROM candidates c
      WHERE sa.id = c.id AND sa.status IN ('PENDING', 'EXECUTING')
      RETURNING sa.id, sa."executedRuleId", c.cause, c.reason
    ),
    runs AS (
      SELECT x."executedRuleId" AS id,
        (array_agg(x.reason ORDER BY x.cause))[1] AS reason,
        EXISTS (
          SELECT 1 FROM "ScheduledAction" o
          WHERE o."executedRuleId" = x."executedRuleId"
            AND o.status IN ('PENDING', 'EXECUTING')
            AND o.id NOT IN (SELECT id FROM cancelled)
        ) AS waiting,
        EXISTS (
          SELECT 1 FROM "ScheduledAction" o
          WHERE o."executedRuleId" = x."executedRuleId" AND o.status = 'FAILED'
        ) AS failed,
        EXISTS (
          SELECT 1 FROM "ExecutedAction" ea
          WHERE ea."executedRuleId" = x."executedRuleId"
        ) AS acted
      FROM cancelled x
      GROUP BY x."executedRuleId"
    )
    UPDATE "ExecutedRule" er
    SET
      reason = CASE
        WHEN NOT runs.waiting AND runs.failed
          THEN ${SCHEDULED_ACTIONS_FAILED_REASON}::text
        WHEN er.reason IS NULL OR er.reason = '' THEN runs.reason
        WHEN strpos(er.reason, runs.reason) > 0 THEN er.reason
        ELSE er.reason || E'\n' || runs.reason
      END,
      status = CASE
        WHEN runs.waiting THEN er.status
        WHEN runs.failed THEN 'ERROR'::"ExecutedRuleStatus"
        WHEN runs.acted THEN 'APPLIED'::"ExecutedRuleStatus"
        ELSE 'SKIPPED'::"ExecutedRuleStatus"
      END,
      "updatedAt" = now()
    FROM runs
    WHERE er.id = runs.id
    RETURNING er.id`;
}

// Column names are fixed here, never taken from input.
function fieldMatches(column: string) {
  const ruleValue = Prisma.raw(`a."${column}"`);
  const storedValue = Prisma.raw(`sa."${column}"`);
  return Prisma.sql`(
    CASE WHEN strpos(${ruleValue}, '{{') > 0
      THEN ${storedValue} LIKE regexp_replace(
        replace(replace(replace(${ruleValue}, '\\', '\\\\'), '%', '\\%'), '_', '\\_'),
        '\\{\\{.*?\\}\\}', '%', 'g'
      ) ESCAPE '\\'
      ELSE ${ruleValue} IS NOT DISTINCT FROM ${storedValue}
    END
  )`;
}

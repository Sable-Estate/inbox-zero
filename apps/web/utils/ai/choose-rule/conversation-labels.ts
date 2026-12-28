import {
  ActionType,
  ClassificationFeedbackEventType,
  ExecutedRuleStatus,
  SystemType,
} from "@/generated/prisma/enums";
import prisma from "@/utils/prisma";
import { ConditionType } from "@/utils/config";
import { isSameOrganization } from "@/utils/email";
import type { EmailProvider } from "@/utils/email/types";
import type { Logger } from "@/utils/logger";
import { hasVariables } from "@/utils/template";
import type { ParsedMessage, RuleWithActions } from "@/utils/types";
import {
  CONVERSATION_STATUS_TYPES,
  CONVERSATION_TRACKING_META_RULE_ID,
  isConversationStatusType,
} from "@/utils/reply-tracker/conversation-status-config";

const CARRIED_ACTION_TYPES: ActionType[] = [
  ActionType.LABEL,
  ActionType.MOVE_FOLDER,
  ActionType.ARCHIVE,
  ActionType.MARK_READ,
  ActionType.STAR,
];

// Only these rules are safe to apply on a reply without asking the AI: they
// label the mail and at most tidy it, never send or draft anything.
export function isCarriableRule(
  rule: Pick<RuleWithActions, "id" | "systemType" | "actions">,
): boolean {
  if (rule.id === CONVERSATION_TRACKING_META_RULE_ID) return false;
  if (isConversationStatusType(rule.systemType)) return false;
  if (rule.systemType === SystemType.COLD_EMAIL) return false;

  const labelActions = rule.actions.filter(
    (action) => action.type === ActionType.LABEL,
  );
  if (!labelActions.length) return false;
  if (
    !rule.actions.every((action) => CARRIED_ACTION_TYPES.includes(action.type))
  )
    return false;

  return !labelActions.some((action) => hasVariables(action.label));
}

export function isConversationReason(reason: unknown) {
  return (
    typeof reason === "object" &&
    reason !== null &&
    "type" in reason &&
    reason.type === ConditionType.CONVERSATION
  );
}

export function hasConversationReason(matchMetadata: unknown) {
  return (
    Array.isArray(matchMetadata) && matchMetadata.some(isConversationReason)
  );
}

// A copy that the AI did not also pick says nothing new about the rule.
export function isUnconfirmedCopy(matchMetadata: unknown) {
  return (
    hasConversationReason(matchMetadata) &&
    !(matchMetadata as { type?: string }[]).some(
      (reason) => reason?.type === ConditionType.AI,
    )
  );
}

export async function hasPreviousConversationStatusRule({
  emailAccountId,
  threadId,
}: {
  emailAccountId: string;
  threadId: string;
}): Promise<boolean> {
  const previousConversationRule = await prisma.executedRule.findFirst({
    where: {
      emailAccountId,
      threadId,
      status: ExecutedRuleStatus.APPLIED,
      rule: { systemType: { in: CONVERSATION_STATUS_TYPES } },
    },
    select: { id: true },
  });

  return !!previousConversationRule;
}

export async function getRemovedRuleIds({
  emailAccountId,
  threadId,
  ruleIds,
}: {
  emailAccountId: string;
  threadId: string;
  ruleIds?: string[];
}): Promise<Set<string>> {
  const removed = await prisma.classificationFeedback.findMany({
    where: {
      emailAccountId,
      threadId,
      eventType: ClassificationFeedbackEventType.LABEL_REMOVED,
      ...(ruleIds ? { ruleId: { in: ruleIds } } : {}),
    },
    select: { ruleId: true },
  });

  return new Set((removed ?? []).map((row) => row.ruleId));
}

/**
 * Finds the rules whose label was put on an earlier mail of this conversation
 * (by a rule run, or by the user) and should go on this mail too.
 * `rules` are already known to be carriable, enabled, not yet matched and not
 * excluded for this mail.
 */
export async function findCarriedRules({
  rules,
  message,
  emailAccountId,
  provider,
  logger,
}: {
  rules: RuleWithActions[];
  message: ParsedMessage;
  emailAccountId: string;
  provider: EmailProvider;
  logger: Logger;
}): Promise<{ carried: RuleWithActions[]; removedRuleIds: Set<string> }> {
  const removedRuleIds = await getRemovedRuleIds({
    emailAccountId,
    threadId: message.threadId,
    ruleIds: rules.map((rule) => rule.id),
  });
  const openRules = rules.filter((rule) => !removedRuleIds.has(rule.id));
  if (!openRules.length) return { carried: [], removedRuleIds };

  const scope = {
    emailAccountId,
    threadId: message.threadId,
    ruleId: { in: openRules.map((rule) => rule.id) },
    messageId: { not: message.id },
  };

  const [executedRows, addedRows] = await Promise.all([
    prisma.executedRule.findMany({
      where: { ...scope, status: ExecutedRuleStatus.APPLIED },
      select: { ruleId: true, messageId: true, matchMetadata: true },
    }),
    prisma.classificationFeedback.findMany({
      where: {
        ...scope,
        eventType: ClassificationFeedbackEventType.LABEL_ADDED,
      },
      select: { ruleId: true, messageId: true },
    }),
  ]);

  // ruleId -> mail ids that carry the rule's label
  const sources = new Map<string, Set<string>>();
  const addSource = (ruleId: string | null, messageId: string) => {
    if (!ruleId) return;
    const set = sources.get(ruleId) ?? new Set<string>();
    set.add(messageId);
    sources.set(ruleId, set);
  };

  for (const row of executedRows ?? []) {
    if (hasConversationReason(row.matchMetadata)) continue;
    addSource(row.ruleId, row.messageId);
  }

  if (addedRows?.length) {
    // A label found by name leaves the executed action's labelId empty, so a
    // copy would pass the self-label filter and look like the user's label.
    const ranOnMail = await prisma.executedRule.findMany({
      where: {
        emailAccountId,
        threadId: message.threadId,
        ruleId: { in: addedRows.map((row) => row.ruleId) },
        messageId: { in: addedRows.map((row) => row.messageId) },
        status: {
          in: [
            ExecutedRuleStatus.APPLIED,
            ExecutedRuleStatus.APPLYING,
            ExecutedRuleStatus.ERROR,
          ],
        },
      },
      select: { ruleId: true, messageId: true },
    });
    const ran = new Set(
      (ranOnMail ?? []).map((row) => `${row.ruleId}:${row.messageId}`),
    );
    for (const row of addedRows) {
      if (!ran.has(`${row.ruleId}:${row.messageId}`))
        addSource(row.ruleId, row.messageId);
    }
  }

  if (!sources.size) return { carried: [], removedRuleIds };

  let threadMessages: ParsedMessage[];
  try {
    threadMessages = await provider.getThreadMessages(message.threadId);
  } catch (error) {
    logger.warn("Could not read thread to carry labels", { error });
    return { carried: [], removedRuleIds };
  }

  const messagesById = new Map(threadMessages.map((m) => [m.id, m]));

  const carried: { rule: RuleWithActions; sourceTime: number }[] = [];
  for (const rule of openRules) {
    const sourceTimes = [...(sources.get(rule.id) ?? [])]
      .map((id) => messagesById.get(id))
      .filter(
        (source): source is ParsedMessage =>
          !!source &&
          isSameOrganization(source.headers.from, message.headers.from),
      )
      .map(getMessageTime);
    if (!sourceTimes.length) continue;
    carried.push({ rule, sourceTime: Math.max(...sourceTimes) });
  }

  const newestSystem = carried
    .filter((item) => item.rule.systemType)
    .sort((a, b) => b.sourceTime - a.sourceTime)[0];

  return {
    carried: carried
      .filter((item) => !item.rule.systemType || item === newestSystem)
      .map((item) => item.rule),
    removedRuleIds,
  };
}

// A reply carries only the rule's labels; the rest of the rule needs a pick.
export function keepLabelActionsOnly<T extends RuleWithActions>(rule: T): T {
  return {
    ...rule,
    actions: rule.actions.filter((action) => action.type === ActionType.LABEL),
  };
}

function getMessageTime(message: ParsedMessage) {
  return Number(message.internalDate) || Date.parse(message.headers.date) || 0;
}

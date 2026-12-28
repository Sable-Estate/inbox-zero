import { after } from "next/server";
import { canActionBeDelayed } from "@/utils/delayed-actions";
import type { ParsedMessage, RuleWithActions } from "@/utils/types";
import {
  ActionType,
  ExecutedRuleStatus,
  GroupItemSource,
  SystemType,
} from "@/generated/prisma/enums";
import type { Prisma, Rule } from "@/generated/prisma/client";
import type { ActionItem } from "@/utils/ai/types";
import {
  AI_LABELS_OFF_REASON,
  findMatchingRules,
} from "@/utils/ai/choose-rule/match-rules";
import { hasVariables } from "@/utils/template";
import { hasPreviousConversationStatusRule } from "@/utils/ai/choose-rule/conversation-labels";
import {
  getActionItemsWithAiArgs,
  type EmailAccountForDrafting,
} from "@/utils/ai/choose-rule/choose-args";
import { executeAct } from "@/utils/ai/choose-rule/execute";
import prisma from "@/utils/prisma";
import { withPrismaRetry } from "@/utils/prisma-retry";
import type {
  MatchReason,
  RuleSelectionMetadata,
} from "@/utils/ai/choose-rule/types";
import { serializeMatchReasons } from "@/utils/ai/choose-rule/types";
import { sanitizeActionFields } from "@/utils/action-item";
import { extractEmailAddress } from "@/utils/email";
import { filterNullProperties } from "@/utils";
import { analyzeSenderPattern } from "@/utils/ai/choose-rule/analyze-sender-pattern";
import { FIRST_TIME_EVENTS, trackFirstTimeEvent } from "@/utils/posthog";
import {
  scheduleDelayedActions,
  cancelScheduledActions,
} from "@/utils/scheduled-actions/scheduler";
import groupBy from "lodash/groupBy";
import type { EmailProvider } from "@/utils/email/types";
import type { ModelType } from "@/utils/llms/model";
import {
  CONVERSATION_TRACKING_INSTRUCTIONS,
  CONVERSATION_TRACKING_META_RULE_ID,
  isConversationStatusType,
} from "@/utils/reply-tracker/conversation-status-config";
import {
  determineConversationStatus,
  updateThreadTrackers,
} from "@/utils/reply-tracker/handle-conversation-status";
import { getAutomaticKind } from "@/utils/reply-tracker/automatic-message";
import { removeConflictingThreadStatusLabels } from "@/utils/reply-tracker/label-helpers";
import { shouldLearnAiSenderPatterns } from "@/utils/rule/ai-sender-pattern-learning";
import {
  hasIncludePatternOnAnotherRule,
  saveLearnedPattern,
} from "@/utils/rule/learned-patterns";
import { internalDateToDate } from "@/utils/date";
import { ConditionType } from "@/utils/config";
import type { Logger } from "@/utils/logger";
import {
  isOrganizationRuleActionTypeAllowed,
  ORGANIZATION_RULE_BLOCKED_ACTION_MESSAGE,
} from "@/utils/organizations/rule-action-types";
import {
  getBlockedLowTrustStaticFromActionTypes,
  LOW_TRUST_STATIC_FROM_OUTBOUND_MESSAGE,
} from "@/utils/rule/static-from-risk";
import {
  isDraftReplyActionType,
  isMessagingChannelActionType,
  isMessagingDraftActionType,
} from "@/utils/actions/draft-reply";

const MODULE = "ai/choose-rule";

export const AI_LABEL_ACTIONS_SKIPPED_REASON =
  "AI labels are off, so actions that need an AI-filled label were skipped";

const INBOX_LEAVING_ACTION_TYPES = new Set<ActionType>([
  ActionType.ARCHIVE,
  ActionType.MOVE_FOLDER,
  ActionType.MARK_SPAM,
  ActionType.DELETE,
]);

export type RunRulesResult = {
  rule?: Pick<
    Rule,
    | "id"
    | "name"
    | "systemType"
    | "instructions"
    | "groupId"
    | "from"
    | "to"
    | "subject"
    | "body"
    | "conditionalOperator"
  > | null;
  actionItems?: ActionItem[];
  reason?: string | null;
  status: ExecutedRuleStatus;
  matchReasons?: MatchReason[];
  selectionMetadata?: RuleSelectionMetadata;
  existing?: boolean;
  createdAt: Date;
};

export async function runRules({
  provider,
  message,
  rules,
  emailAccount,
  isTest,
  modelType,
  logger,
  skipArchive,
  skipDraftReplies,
  signal,
}: {
  provider: EmailProvider;
  message: ParsedMessage;
  rules: RuleWithActions[];
  emailAccount: EmailAccountForDrafting;
  isTest: boolean;
  modelType: ModelType;
  logger: Logger;
  skipArchive?: boolean;
  skipDraftReplies?: boolean;
  // Asked before each rule's result is written.
  signal?: AbortSignal;
}): Promise<RunRulesResult[]> {
  const batchTimestamp = new Date(); // Single timestamp for this batch execution
  const { regularRules, conversationRules } = prepareRulesWithMetaRule(rules);

  const results = await findMatchingRules({
    rules: regularRules,
    message,
    emailAccount,
    provider,
    modelType,
    logger,
  });

  const calendarAwareMatches = ensureConversationRuleForAiCalendarMatch({
    conversationRules,
    regularRules,
    matches: results.matches,
    logger,
  });

  // Auto-reapply conversation tracking for thread continuity
  const conversationAwareMatches = await ensureConversationRuleContinuity({
    emailAccountId: emailAccount.id,
    threadId: message.threadId,
    conversationRules,
    regularRules,
    matches: calendarAwareMatches,
    logger,
  });

  // Separate regular matches from conversation meta-rule
  const regularMatches = conversationAwareMatches.filter(
    (m) => !isConversationRule(m.rule.id),
  );
  const conversationMatch = conversationAwareMatches.find((m) =>
    isConversationRule(m.rule.id),
  );

  // Resolve conversation meta-rule to actual rule (e.g., TO_REPLY)
  const matchesWithFlags: {
    rule: RuleWithActions;
    matchReasons?: MatchReason[];
    resolvedReason?: string;
    isConversationRule: boolean;
  }[] = regularMatches.map((m) => ({
    ...m,
    isConversationRule: false,
  }));

  let skippedConversationReason: string | undefined;

  if (conversationMatch && emailAccount.aiLabelsEnabled === false) {
    skippedConversationReason = AI_LABELS_OFF_REASON;
  } else if (conversationMatch) {
    const { rule, reason } = await determineConversationStatus({
      conversationRules,
      message,
      emailAccount,
      provider,
      modelType,
      isTest,
    });
    if (rule) {
      matchesWithFlags.push({
        rule,
        matchReasons: conversationMatch.matchReasons,
        resolvedReason: reason,
        isConversationRule: true,
      });
    } else {
      // Track why conversation rule was skipped (e.g., determined FYI but rule disabled)
      skippedConversationReason = reason;
    }
  }

  const executableMatches = skipDraftReplies
    ? removeDraftReplyActionsFromMatches(matchesWithFlags)
    : matchesWithFlags;
  // Filter before drafts are combined: a personal rule's channel draft can
  // move onto a matched team rule's draft, and must survive the team filter.
  const teamFilteredMatches = filterOrganizationRuleActions(
    executableMatches,
    logger,
  );
  const finalMatches = limitDraftEmailActions(teamFilteredMatches, logger);

  logger.trace("Matching rule", () => ({
    module: MODULE,
    results: finalMatches.map(filterNullProperties),
  }));

  if (!finalMatches.length) {
    const reason =
      skippedConversationReason || results.reasoning || "No rules matched";
    if (!isTest) {
      await withPrismaRetry(
        () =>
          prisma.executedRule.create({
            data: {
              threadId: message.threadId,
              messageId: message.id,
              automated: true,
              reason,
              matchMetadata: undefined,
              status: ExecutedRuleStatus.SKIPPED,
              emailAccount: { connect: { id: emailAccount.id } },
            },
          }),
        { logger },
      );
    }

    return [
      {
        rule: null,
        reason,
        status: ExecutedRuleStatus.SKIPPED,
        selectionMetadata: results.selectionMetadata,
        createdAt: batchTimestamp,
      },
    ];
  }

  const executedRules: RunRulesResult[] = [];
  const queuedSenderPatternAnalyses = new Set<string>();

  for (const result of finalMatches) {
    const ruleToExecute = result.rule;
    const reasonToUse = result.resolvedReason || results.reasoning;

    if (!result.isConversationRule) {
      analyzeSenderPatternIfAiMatch({
        isTest,
        result,
        message,
        emailAccount,
        modelType,
        queuedSenderPatternAnalyses,
        logger,
      });
    }

    signal?.throwIfAborted();
    const executedRule = await executeMatchedRule(
      ruleToExecute,
      message,
      emailAccount,
      provider,
      reasonToUse,
      result.matchReasons,
      isTest,
      modelType,
      batchTimestamp,
      logger,
      skipArchive,
      skipDraftReplies,
      result.skippedTeamActions,
    );

    executedRules.push({
      ...executedRule,
      selectionMetadata: results.selectionMetadata,
      status:
        executedRule.status ||
        executedRule.executedRule?.status ||
        ExecutedRuleStatus.APPLIED,
    });
  }

  return executedRules;
}

function prepareRulesWithMetaRule(rules: RuleWithActions[]): {
  regularRules: RuleWithActions[];
  conversationRules: RuleWithActions[];
} {
  // Separate conversation status rules from regular rules
  const conversationRules = rules.filter((r) =>
    isConversationStatusType(r.systemType),
  );
  const regularRules = rules.filter(
    (r) => !isConversationStatusType(r.systemType),
  );

  // If any conversation status rules are enabled, create a meta-rule
  if (conversationRules.some((r) => r.enabled)) {
    const template = conversationRules[0];

    // Each status rule's own sender patterns are checked once its status is
    // known, so the meta rule must not inherit them from the template.
    const metaRule = {
      ...template,
      id: CONVERSATION_TRACKING_META_RULE_ID,
      name: "Conversations",
      instructions: CONVERSATION_TRACKING_INSTRUCTIONS,
      groupId: null,
      from: null,
      to: null,
      subject: null,
      body: null,
      enabled: true,
      runOnThreads: true,
      systemType: null,
      actions: [],
    };

    regularRules.push(metaRule);
  }

  return { regularRules, conversationRules };
}

export function ensureConversationRuleForAiCalendarMatch<
  T extends { rule: RuleWithActions; matchReasons?: MatchReason[] },
>({
  conversationRules,
  regularRules,
  matches,
  logger,
}: {
  conversationRules: RuleWithActions[];
  regularRules: RuleWithActions[];
  matches: T[];
  logger: Logger;
}): T[] {
  if (!conversationRules.some((rule) => rule.enabled)) {
    return matches;
  }

  const hasAiCalendarMatch = matches.some(
    (match) =>
      match.rule.systemType === SystemType.CALENDAR &&
      !match.matchReasons?.some(
        (reason) =>
          reason.type === ConditionType.PRESET &&
          reason.systemType === SystemType.CALENDAR,
      ) &&
      match.matchReasons?.some(
        (reason) =>
          reason.type === ConditionType.AI ||
          reason.type === ConditionType.CONVERSATION,
      ),
  );

  if (!hasAiCalendarMatch) {
    return matches;
  }

  if (matches.some((match) => isConversationRule(match.rule.id))) {
    return matches;
  }

  const metaRule = regularRules.find((rule) => isConversationRule(rule.id));
  if (!metaRule) {
    return matches;
  }

  logger.info("Adding conversation meta rule for AI-selected calendar match", {
    module: MODULE,
  });

  return [
    ...matches,
    {
      rule: metaRule,
      matchReasons: [{ type: ConditionType.STATIC }],
    } as T,
  ];
}

async function executeMatchedRule(
  matchedRule: RuleWithActions,
  message: ParsedMessage,
  emailAccount: EmailAccountForDrafting,
  client: EmailProvider,
  reason: string | undefined,
  matchReasons: MatchReason[] | undefined,
  isTest: boolean,
  modelType: ModelType,
  batchTimestamp: Date,
  logger: Logger,
  skipArchive?: boolean,
  skipDraftReplies?: boolean,
  skippedTeamActions?: boolean,
) {
  const rule =
    emailAccount.aiLabelsEnabled === false
      ? withoutAiLabelActions(matchedRule)
      : matchedRule;
  const blockedActionTypes = getBlockedLowTrustStaticFromActionTypes(
    rule.from,
    rule.actions.map((action) => action.type),
  );

  let actionItems: Awaited<ReturnType<typeof getActionItemsWithAiArgs>> = [];

  if (blockedActionTypes.length < rule.actions.length) {
    actionItems = await getActionItemsWithAiArgs({
      message,
      emailAccount,
      selectedRule: rule,
      client,
      modelType,
      logger,
      isTest,
    });

    if (blockedActionTypes.length) {
      const blockedSet = new Set(blockedActionTypes);
      actionItems = actionItems.filter((item) => !blockedSet.has(item.type));
    }
  }

  if (skipArchive) {
    actionItems = actionItems.filter(
      (item) => item.type !== ActionType.ARCHIVE,
    );
  }

  actionItems = removeUnconfiguredMessagingChannelActions({
    actionItems,
    logger,
  });

  const skippedDraftOnlyRule = skipDraftReplies && rule.actions.length === 0;
  const skippedAiLabelActions =
    rule.actions.length === 0 && matchedRule.actions.length > 0;

  if (
    actionItems.length === 0 &&
    (blockedActionTypes.length ||
      skippedDraftOnlyRule ||
      skippedTeamActions ||
      skippedAiLabelActions)
  ) {
    const skipReason = skippedTeamActions
      ? ORGANIZATION_RULE_BLOCKED_ACTION_MESSAGE
      : skippedAiLabelActions
        ? AI_LABELS_OFF_REASON
        : skippedDraftOnlyRule
          ? "Draft replies were disabled for this bulk run"
          : LOW_TRUST_STATIC_FROM_OUTBOUND_MESSAGE;
    const reasonToUse = reason ? `${reason}. ${skipReason}` : skipReason;
    let executedRule = null;

    if (!isTest) {
      executedRule = await prisma.executedRule.create({
        data: {
          messageId: message.id,
          threadId: message.threadId,
          automated: true,
          status: ExecutedRuleStatus.SKIPPED,
          reason: reasonToUse,
          matchMetadata: serializeMatchReasons(matchReasons),
          rule: rule?.id ? { connect: { id: rule.id } } : undefined,
          fromOrganizationRule: Boolean(rule?.organizationRuleId),
          emailAccount: { connect: { id: emailAccount.id } },
          createdAt: batchTimestamp,
        },
      });
    }

    return {
      rule,
      actionItems: [],
      executedRule,
      reason: reasonToUse,
      status: ExecutedRuleStatus.SKIPPED,
      matchReasons,
      createdAt: batchTimestamp,
    };
  }

  const executionReason =
    rule.actions.length < matchedRule.actions.length
      ? [reason, AI_LABEL_ACTIONS_SKIPPED_REASON].filter(Boolean).join(". ")
      : reason;

  // The scheduler skips non-delayable types, so a delay stored on one (e.g.
  // from older rule data) would silently drop the action. Run it now instead.
  const { immediateActions, delayedActions } = groupBy(actionItems, (item) =>
    item.delayInMinutes != null &&
    item.delayInMinutes > 0 &&
    canActionBeDelayed(item.type)
      ? "delayedActions"
      : "immediateActions",
  );

  if (isTest) {
    return {
      rule,
      actionItems,
      executedRule: null,
      reason: executionReason,
      matchReasons,
      createdAt: batchTimestamp,
    };
  }

  const executedRule: Prisma.ExecutedRuleGetPayload<{
    include: { actionItems: true };
  }> = await withPrismaRetry(
    () =>
      prisma.executedRule.create({
        data: {
          actionItems: {
            createMany: {
              data:
                // Only save immediate actions as ExecutedActions
                immediateActions?.map((item) => {
                  const {
                    delayInMinutes: _delayInMinutes,
                    ...executedActionFields
                  } = sanitizeActionFields(item);
                  return {
                    ...executedActionFields,
                    staticAttachments:
                      item.staticAttachments != null
                        ? (item.staticAttachments as Prisma.InputJsonValue)
                        : undefined,
                    integrationArgs:
                      item.integrationArgs != null
                        ? (item.integrationArgs as Prisma.InputJsonValue)
                        : undefined,
                    selectedAttachments:
                      item.selectedAttachments != null
                        ? (item.selectedAttachments as Prisma.InputJsonValue)
                        : undefined,
                    draftModelProvider: item.draftModelProvider ?? null,
                    draftModelName: item.draftModelName ?? null,
                    draftPipelineVersion: isDraftReplyActionType(item.type)
                      ? (item.draftPipelineVersion ?? null)
                      : null,
                    draftContextMetadata:
                      isDraftReplyActionType(item.type) &&
                      item.draftContextMetadata
                        ? (item.draftContextMetadata as Prisma.InputJsonValue)
                        : undefined,
                  };
                }) || [],
            },
          },
          messageId: message.id,
          threadId: message.threadId,
          automated: true,
          status: ExecutedRuleStatus.APPLYING, // Changed from PENDING - rules are now always automated
          reason: executionReason,
          matchMetadata: serializeMatchReasons(matchReasons),
          rule: rule?.id ? { connect: { id: rule.id } } : undefined,
          fromOrganizationRule: Boolean(rule?.organizationRuleId),
          emailAccount: { connect: { id: emailAccount.id } },
          createdAt: batchTimestamp, // Use batch timestamp for grouping
        },
        include: { actionItems: true },
      }),
    { logger },
  );

  after(() =>
    trackFirstTimeEvent({
      emailAccountId: emailAccount.id,
      event: FIRST_TIME_EVENTS.FIRST_AUTOMATED_RULE_RUN,
    }),
  );

  // Re-saving a pattern that was itself the match teaches us nothing, and it would
  // overwrite how the pattern was originally learned. Taking a message out of junk
  // relies on that provenance to undo what junking it taught us.
  if (
    rule.systemType === SystemType.COLD_EMAIL &&
    !matchReasons?.some(
      (matchReason) => matchReason.type === ConditionType.LEARNED_PATTERN,
    ) &&
    shouldLearnAiSenderPatterns({
      user: emailAccount.user,
      modelType,
    })
  ) {
    // Learning is best-effort; the rule's actions below must still run.
    try {
      // A sender another enabled rule already files isn't cold outreach to this
      // user. Pinning them here would outrank that rule on every later email,
      // without the cold-email checks running again.
      const claimedByAnotherRule = await hasIncludePatternOnAnotherRule({
        emailAccountId: emailAccount.id,
        from: message.headers.from,
        ruleId: rule.id,
      });

      if (claimedByAnotherRule) {
        logger.info(
          "Skipping cold email pattern for a sender another rule files",
        );
      } else {
        await saveLearnedPattern({
          emailAccountId: emailAccount.id,
          from:
            extractEmailAddress(message.headers.from) || message.headers.from,
          ruleId: rule.id,
          logger,
          reason,
          messageId: message.id,
          threadId: message.threadId,
          source: GroupItemSource.AI,
        });
      }
    } catch (error) {
      logger.error("Failed to learn cold email sender pattern", { error });
    }
  }

  if (isConversationStatusType(rule.systemType)) {
    await Promise.all([
      removeConflictingThreadStatusLabels({
        emailAccountId: emailAccount.id,
        threadId: message.threadId,
        systemType: rule.systemType,
        provider: client,
        logger,
      }),
      updateThreadTrackers({
        emailAccountId: emailAccount.id,
        threadId: message.threadId,
        messageId: message.id,
        sentAt: internalDateToDate(message.internalDate),
        status: rule.systemType,
        // Neither an automatic answer nor a failed delivery notice is an answer:
        // the wait goes on, and reading the conversation decides whether the
        // notice names a main recipient.
        keepAwaiting: getAutomaticKind(message) !== null,
      }),
    ]);
  }

  let finalStatus: ExecutedRuleStatus | undefined;

  if (executedRule) {
    if (delayedActions?.length > 0) {
      // Cancels existing scheduled actions to avoid duplicates
      await cancelScheduledActions({
        emailAccountId: emailAccount.id,
        messageId: message.id,
        threadId: message.threadId,
        ruleId: rule.id,
        reason: "Superseded by new rule execution",
      });
      await scheduleDelayedActions({
        executedRuleId: executedRule.id,
        actionItems: delayedActions,
        messageId: message.id,
        threadId: message.threadId,
        emailAccountId: emailAccount.id,
      });
    }

    // Execute immediate actions if any
    if (immediateActions?.length > 0) {
      finalStatus = await executeAct({
        client,
        emailAccount: {
          email: emailAccount.email,
          id: emailAccount.id,
          userId: emailAccount.userId,
        },
        logger,
        executedRule,
        message,
      });
    } else if (!delayedActions?.length) {
      // No actions at all (neither immediate nor delayed), mark as applied
      await withPrismaRetry(
        () =>
          prisma.executedRule.update({
            where: { id: executedRule.id },
            data: { status: ExecutedRuleStatus.APPLIED },
          }),
        { logger },
      );
      finalStatus = ExecutedRuleStatus.APPLIED;
    }
  }

  // Note: If there are ONLY delayed actions (no immediate), status stays APPLYING
  // and will be updated to APPLIED by checkAndCompleteExecutedRule() when scheduled actions finish
  return {
    rule,
    actionItems,
    executedRule,
    reason: executionReason,
    matchReasons,
    status: finalStatus,
    createdAt: batchTimestamp,
  };
}

function removeUnconfiguredMessagingChannelActions<
  TAction extends {
    id: string;
    type: ActionType;
    messagingChannelId?: string | null;
  },
>({ actionItems, logger }: { actionItems: TAction[]; logger: Logger }) {
  return actionItems.filter((action) => {
    if (!isMessagingChannelActionType(action.type)) return true;
    if (action.messagingChannelId?.trim()) return true;

    logger.warn("Skipping messaging channel action without channel", {
      actionId: action.id,
      actionType: action.type,
    });

    return false;
  });
}

async function analyzeSenderPatternIfAiMatch({
  isTest,
  result,
  message,
  emailAccount,
  modelType,
  queuedSenderPatternAnalyses,
  logger,
}: {
  isTest: boolean;
  result: { rule?: Rule | null; matchReasons?: MatchReason[] };
  message: ParsedMessage;
  emailAccount: EmailAccountForDrafting;
  modelType: ModelType;
  queuedSenderPatternAnalyses: Set<string>;
  logger: Logger;
}) {
  if (shouldAnalyzeSenderPattern({ isTest, result, emailAccount, modelType })) {
    const fromAddress = extractEmailAddress(message.headers.from);
    if (fromAddress) {
      const normalizedFromAddress = fromAddress.toLowerCase();
      const analysisKey = `${emailAccount.id}:${normalizedFromAddress}`;

      if (queuedSenderPatternAnalyses.has(analysisKey)) return;
      queuedSenderPatternAnalyses.add(analysisKey);

      after(async () => {
        let senderAlreadyAnalyzed = false;
        try {
          senderAlreadyAnalyzed = await isSenderPatternAlreadyAnalyzed({
            emailAccountId: emailAccount.id,
            from: normalizedFromAddress,
          });
        } catch (error) {
          logger.error("Failed to check sender pattern analyzed status", {
            error,
          });
        }

        if (senderAlreadyAnalyzed) {
          logger.trace(
            "Skipping sender pattern analysis; sender already analyzed",
          );
          return;
        }

        await analyzeSenderPattern(
          {
            emailAccountId: emailAccount.id,
            from: normalizedFromAddress,
          },
          logger,
        );
      });
    }
  }
}

/** @internal Exported for testing */
export function shouldAnalyzeSenderPattern({
  isTest,
  result,
  emailAccount,
  modelType,
}: {
  isTest: boolean;
  result: { rule?: Rule | null; matchReasons?: MatchReason[] };
  emailAccount: EmailAccountForDrafting;
  modelType: ModelType;
}) {
  if (isTest) return false;
  // The analysis asks a model; a preset match such as a calendar invite needs none.
  if (emailAccount.aiLabelsEnabled === false) return false;
  if (
    !shouldLearnAiSenderPatterns({
      user: emailAccount.user,
      modelType,
    })
  ) {
    return false;
  }
  if (!result.rule) return false;
  if (isConversationStatusType(result.rule.systemType)) return false;

  // Cold email blocker has its own AI analysis and stores senders in ColdEmail table
  // No need for learned pattern analysis
  if (result.rule.systemType === SystemType.COLD_EMAIL) return false;

  // A copy of an earlier label teaches nothing about the sender
  if (
    result.matchReasons?.some(
      (reason) => reason.type === ConditionType.CONVERSATION,
    )
  ) {
    return false;
  }

  // skip if we already matched for static reasons
  // learnings only needed for rules that would run through an ai
  if (
    result.matchReasons?.some(
      (reason) =>
        reason.type === ConditionType.STATIC ||
        reason.type === ConditionType.LEARNED_PATTERN,
    )
  ) {
    return false;
  }

  return true;
}

async function isSenderPatternAlreadyAnalyzed({
  emailAccountId,
  from,
}: {
  emailAccountId: string;
  from: string;
}) {
  // Prisma's case-insensitive equality emits ILIKE, but this query needs to
  // match the partial functional index on lower(email).
  const [existingCheck] = await prisma.$queryRaw<Array<{ id: string }>>`
    SELECT "id"
    FROM "Newsletter"
    WHERE "emailAccountId" = ${emailAccountId}
      AND "patternAnalyzed" = true
      AND lower("email") = lower(${from})
    LIMIT 1
  `;

  return !!existingCheck;
}

/**
 * Ensures conversation tracking continues throughout a thread.
 * If a conversation meta rule was previously applied to any email in this thread,
 * we automatically add it to matches even if the AI didn't select it.
 * This ensures conversation tracking continues consistently throughout the thread.
 *
 * Note: The meta rule is still passed to the AI (in regularRules), which may
 * influence it to select the rule naturally, but we enforce it regardless.
 *
 * Returns a new array of matches (does not mutate the input).
 *
 * @internal Exported for testing
 */
export async function ensureConversationRuleContinuity({
  emailAccountId,
  threadId,
  conversationRules,
  regularRules,
  matches,
  logger,
}: {
  emailAccountId: string;
  threadId: string;
  conversationRules: RuleWithActions[];
  regularRules: RuleWithActions[];
  matches: { rule: RuleWithActions; matchReasons?: MatchReason[] }[];
  logger: Logger;
}): Promise<{ rule: RuleWithActions; matchReasons?: MatchReason[] }[]> {
  if (conversationRules.length === 0) {
    return matches;
  }

  const hadConversationRuleInThread = await hasPreviousConversationStatusRule({
    emailAccountId,
    threadId,
  });

  if (!hadConversationRuleInThread) {
    return matches;
  }

  const hasConversationMetaRuleInMatches = matches.some((match) =>
    isConversationRule(match.rule.id),
  );

  if (hasConversationMetaRuleInMatches) {
    return matches;
  }

  logger.info(
    "Automatically adding conversation meta rule due to previous application in thread",
    { module: MODULE },
  );

  // Find the meta rule in regularRules
  const metaRule = regularRules.find((r) => isConversationRule(r.id));

  if (!metaRule) {
    return matches;
  }

  return [
    ...matches,
    {
      rule: metaRule,
      matchReasons: [
        {
          type: ConditionType.STATIC,
        },
      ],
    },
  ];
}

function isConversationRule(ruleId: string): boolean {
  return ruleId === CONVERSATION_TRACKING_META_RULE_ID;
}

/**
 * Limits drafting to a single rule selection.
 * If there are multiple rules with draft reply actions, we prefer the first static
 * drafting rule (fixed content) over a fully dynamic drafting rule. Configured
 * messaging destinations from the other matched draft rules are moved onto the
 * selected draft rule so the single generated draft can still fan out to every
 * matched channel.
 */
export function limitDraftEmailActions<
  T extends { rule: RuleWithActions; matchReasons?: MatchReason[] },
>(matches: T[], logger: Logger): T[] {
  const draftCandidates = matches.flatMap((match) =>
    match.rule.actions
      .filter((action) => isDraftReplyActionType(action.type))
      .map((action) => ({
        match,
        action,
        hasFixedContent: Boolean(action.content?.trim()),
      })),
  );

  if (draftCandidates.length <= 1) {
    return matches;
  }

  // Prefer static drafts (with fixed content) over fully dynamic drafts (no fixed content)
  // If multiple static drafts exist, use the first one encountered
  const preferredCandidate =
    draftCandidates.find((candidate) => candidate.hasFixedContent) ||
    draftCandidates[0];

  const selectedMatch = preferredCandidate.match;
  const selectedDraftRuleId = selectedMatch.rule.id;
  const selectedDraftAction = preferredCandidate.action;

  logger.info("Limiting draft actions to a single rule selection", {
    module: MODULE,
    selectedDraftRuleId,
  });

  const copiedMessagingActions = collectMessagingChannelsFromOtherRules({
    matches,
    selectedMatch,
    selectedDraftAction,
  });

  return matches.map((match) => {
    if (match.rule.id === selectedDraftRuleId) {
      if (!copiedMessagingActions.length) {
        return match;
      }

      return {
        ...match,
        rule: {
          ...match.rule,
          actions: [...match.rule.actions, ...copiedMessagingActions],
        },
      };
    }

    const hasExtraDrafts = match.rule.actions.some((action) =>
      isDraftReplyActionType(action.type),
    );

    if (!hasExtraDrafts) {
      return match;
    }

    return {
      ...match,
      rule: {
        ...match.rule,
        actions: match.rule.actions.filter(
          (action) => !isDraftReplyActionType(action.type),
        ),
      },
    };
  });
}

function collectMessagingChannelsFromOtherRules<
  T extends { rule: RuleWithActions },
>({
  matches,
  selectedMatch,
  selectedDraftAction,
}: {
  matches: T[];
  selectedMatch: T;
  selectedDraftAction: RuleWithActions["actions"][number];
}) {
  const seenChannelIds = new Set(
    selectedMatch.rule.actions
      .filter((action) => isMessagingDraftActionType(action.type))
      .map((action) => action.messagingChannelId?.trim())
      .filter((channelId): channelId is string => Boolean(channelId)),
  );

  const actions: RuleWithActions["actions"] = [];

  for (const match of matches) {
    if (match === selectedMatch) continue;

    for (const action of match.rule.actions) {
      if (!isMessagingDraftActionType(action.type)) continue;

      const messagingChannelId = action.messagingChannelId?.trim();
      if (!messagingChannelId || seenChannelIds.has(messagingChannelId)) {
        continue;
      }

      seenChannelIds.add(messagingChannelId);
      actions.push({
        ...action,
        subject: selectedDraftAction.subject,
        content: selectedDraftAction.content,
        to: selectedDraftAction.to,
        cc: selectedDraftAction.cc,
        bcc: selectedDraftAction.bcc,
        delayInMinutes: selectedDraftAction.delayInMinutes,
        staticAttachments: selectedDraftAction.staticAttachments,
      });
    }
  }

  return actions;
}

// Copies of team rules sort and draft; a stored action the allow list does not
// name is not run. The match carries whether the filter emptied the rule, so
// the result is still recorded as skipped with the team-rule reason.
function filterOrganizationRuleActions<T extends { rule: RuleWithActions }>(
  matches: T[],
  logger: Logger,
): (T & { skippedTeamActions: boolean })[] {
  return matches.map((match) => {
    if (!match.rule.organizationRuleId)
      return { ...match, skippedTeamActions: false };
    const actions = match.rule.actions.filter((action) =>
      isOrganizationRuleActionTypeAllowed(action.type),
    );
    const skipped = match.rule.actions.filter(
      (action) => !isOrganizationRuleActionTypeAllowed(action.type),
    );
    if (skipped.length) {
      logger.info("Skipping team rule actions that are not allowed", {
        module: MODULE,
        ruleId: match.rule.id,
        actionTypes: skipped.map((action) => action.type),
      });
    }
    return {
      ...match,
      rule: { ...match.rule, actions },
      skippedTeamActions: match.rule.actions.length > 0 && actions.length === 0,
    };
  });
}

// Without AI a label name with a variable can't be filled in, so those LABEL
// actions are dropped. The rule for the others: ARCHIVE, MOVE_FOLDER, MARK_SPAM
// and DELETE are dropped only when the rule had a LABEL and dropping left it
// with none, so mail never leaves the inbox without the label the rule meant to
// give it. A rule that never had a LABEL (only ARCHIVE, say) needs no AI and
// keeps all its actions; so does a rule that still has a fixed LABEL.
function withoutAiLabelActions(rule: RuleWithActions): RuleWithActions {
  const hadLabel = rule.actions.some(
    (action) => action.type === ActionType.LABEL,
  );
  const actions = rule.actions.filter(
    (action) =>
      !(action.type === ActionType.LABEL && hasVariables(action.label)),
  );
  const hasLabelLeft = actions.some(
    (action) => action.type === ActionType.LABEL,
  );
  if (!hadLabel || hasLabelLeft) return { ...rule, actions };
  return {
    ...rule,
    actions: actions.filter(
      (action) => !INBOX_LEAVING_ACTION_TYPES.has(action.type),
    ),
  };
}

function removeDraftReplyActionsFromMatches<
  T extends { rule: RuleWithActions },
>(matches: T[]): T[] {
  return matches.map((match) => ({
    ...match,
    rule: {
      ...match.rule,
      actions: match.rule.actions.filter(
        (action) => !isDraftReplyActionType(action.type),
      ),
    },
  }));
}

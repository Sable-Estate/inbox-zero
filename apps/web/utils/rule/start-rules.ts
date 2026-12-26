import { ActionType } from "@/generated/prisma/enums";
import prisma from "@/utils/prisma";
import { createEmailProvider } from "@/utils/email/provider";
import type { Logger } from "@/utils/logger";
import { CONVERSATION_STATUS_TYPES } from "@/utils/reply-tracker/conversation-status-config";
import { getActionsFromCategoryAction } from "@/utils/rule/category-action-actions";
import { getCategoryAction, getRuleConfig } from "@/utils/rule/consts";
import { upsertSystemRule } from "@/utils/rule/rule";
import { getEmailAccountForRuleExecution } from "@/utils/user/get";
import { bulkProcessInboxEmails } from "@/utils/ai/choose-rule/bulk-process-emails";
import { ONBOARDING_PROCESS_EMAILS_COUNT } from "@/utils/config";

/**
 * Gives a mailbox the four conversation rules, labelled and without a draft
 * action, the first time it is called. Rules that already exist are left as
 * they are. Once the rules are settled the mailbox is marked, so rules that
 * are later deleted or switched off are not made again.
 */
export async function startRulesForMailbox({
  emailAccountId,
  provider,
  logger,
}: {
  emailAccountId: string;
  provider: string;
  logger: Logger;
}): Promise<"started" | "already-started" | "missing"> {
  const marker = await prisma.emailAccount.findUnique({
    where: { id: emailAccountId },
    select: { startRulesAt: true },
  });
  if (!marker) return "missing";
  if (marker.startRulesAt) return "already-started";

  const emailAccount = await getEmailAccountForRuleExecution({
    emailAccountId,
  });
  if (!emailAccount) return "missing";

  const emailProvider = await createEmailProvider({
    emailAccountId,
    provider,
    logger,
  });

  const configs = CONVERSATION_STATUS_TYPES.map((systemType) => ({
    systemType,
    ...getRuleConfig(systemType),
  }));

  const existing = await prisma.rule.findMany({
    where: {
      emailAccountId,
      OR: [
        { systemType: { in: configs.map((c) => c.systemType) } },
        { name: { in: configs.map((c) => c.name) } },
      ],
    },
    select: { systemType: true, name: true },
  });

  let createdCount = 0;

  for (const config of configs) {
    const hasRule = existing.some(
      (rule) =>
        rule.systemType === config.systemType || rule.name === config.name,
    );
    if (hasRule) continue;

    const actions = await getActionsFromCategoryAction({
      ruleName: config.name,
      categoryAction: getCategoryAction(config.systemType, provider),
      label: config.label,
      hasDigest: false,
      draftReply: false,
      emailProvider,
      logger,
      systemType: config.systemType,
    });

    // Label lookup swallows provider errors; a rule without its label id
    // would be marked as done and never repaired.
    if (actions.some((a) => a.type === ActionType.LABEL && !a.labelId))
      throw new Error(`Label for ${config.name} could not be created`);

    await upsertSystemRule({
      name: config.name,
      instructions: config.instructions,
      actions,
      emailAccountId,
      systemType: config.systemType,
      runOnThreads: config.runOnThreads,
      enabled: true,
      logger,
    });
    createdCount++;
  }

  // Only the run that sets the mark looks at the inbox, so two runs at once
  // do not pay for the same mails twice.
  const { count } = await prisma.emailAccount.updateMany({
    where: { id: emailAccountId, startRulesAt: null },
    data: { startRulesAt: new Date() },
  });

  if (count === 1 && createdCount > 0) {
    await bulkProcessInboxEmails({
      emailAccount,
      provider,
      maxEmails: ONBOARDING_PROCESS_EMAILS_COUNT,
      skipArchive: true,
      logger,
    });
  }

  return "started";
}

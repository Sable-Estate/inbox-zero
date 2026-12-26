import { ActionType, type SystemType } from "@/generated/prisma/enums";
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

  const missing = [];
  for (const config of configs) {
    if (!(await hasRule(emailAccountId, config))) missing.push(config);
  }

  // Every label is resolved before the first rule is written, so a provider
  // error leaves no half-made set behind for the person to delete.
  const prepared = [];
  for (const config of missing) {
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

    prepared.push({ config, actions });
  }

  for (const { config, actions } of prepared) {
    // Onboarding or another run may have settled the mailbox meanwhile; what
    // they left must stay, so look again right before each write.
    if (await isSettledOrHasRule(emailAccountId, config)) continue;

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
  }

  // Only the run that sets the mark looks at the inbox, so two runs at once
  // do not pay for the same mails twice.
  const { count } = await prisma.emailAccount.updateMany({
    where: { id: emailAccountId, startRulesAt: null },
    data: { startRulesAt: new Date() },
  });

  if (count === 1) {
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

async function hasRule(
  emailAccountId: string,
  config: { systemType: SystemType; name: string },
) {
  const rule = await prisma.rule.findFirst({
    where: {
      emailAccountId,
      OR: [{ systemType: config.systemType }, { name: config.name }],
    },
    select: { id: true },
  });
  return !!rule;
}

async function isSettledOrHasRule(
  emailAccountId: string,
  config: { systemType: SystemType; name: string },
) {
  const mailbox = await prisma.emailAccount.findUnique({
    where: { id: emailAccountId },
    select: { startRulesAt: true },
  });
  if (mailbox?.startRulesAt) return true;
  return hasRule(emailAccountId, config);
}

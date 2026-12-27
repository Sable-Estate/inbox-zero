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
 * action. Rules that already exist are left as they are, so a start that
 * stopped halfway is finished.
 *
 * A mailbox that already has a rule outside the four, or one of the four with
 * an action other than a label, is only marked: its owner has set it up, and
 * nothing may be drafted or sent for them.
 *
 * "started" means the four rules are there and the mailbox is not marked yet:
 * the caller owes it one `lookAtFirstMails`, which sets the mark. Rules that
 * are deleted or switched off after the mark are not made again.
 */
export async function startRulesForMailbox({
  emailAccountId,
  provider,
  logger,
  signal,
}: {
  emailAccountId: string;
  provider: string;
  logger: Logger;
  signal?: AbortSignal;
}): Promise<"started" | "already-started" | "has-own-rules" | "missing"> {
  const marker = await prisma.emailAccount.findUnique({
    where: { id: emailAccountId },
    select: { startRulesAt: true },
  });
  if (!marker) return "missing";
  if (marker.startRulesAt) return "already-started";

  if (await hasOwnRule(emailAccountId)) {
    await markStarted(emailAccountId);
    return "has-own-rules";
  }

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
    signal?.throwIfAborted();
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
    // A start that ran out of time is tried again later; it must not write now.
    signal?.throwIfAborted();

    // Onboarding or another run may have settled the mailbox meanwhile; what
    // they left must stay, so look again right before each write.
    if (await isSettledOrHasRule(emailAccountId, config)) continue;
    signal?.throwIfAborted();

    await upsertSystemRule({
      name: config.name,
      instructions: config.instructions,
      actions,
      emailAccountId,
      systemType: config.systemType,
      runOnThreads: config.runOnThreads,
      enabled: true,
      logger,
      signal,
    });
  }

  return "started";
}

/**
 * Runs the four rules over the newest inbox mails once. The mark is set just
 * before, so a look that is never reached leaves the mailbox for the next run,
 * and two runs at once do not pay for the same mails twice. A look cut off by
 * its signal takes the mark back, so the next run goes on; the mails it
 * finished have a result and are not run again. Drafts are skipped: a new
 * mailbox gets labels only.
 */
export async function lookAtFirstMails({
  emailAccountId,
  provider,
  logger,
  signal,
}: {
  emailAccountId: string;
  provider: string;
  logger: Logger;
  signal?: AbortSignal;
}) {
  // A rule added since the start is the owner's own; it must not run on old mail.
  if (await hasOwnRule(emailAccountId)) {
    await markStarted(emailAccountId);
    return;
  }

  const emailAccount = await getEmailAccountForRuleExecution({
    emailAccountId,
  });
  if (!emailAccount) return;

  const markedAt = await markStarted(emailAccountId);
  if (!markedAt) return;

  // A look that hangs past its limit never reaches the catch below, so the
  // mark is taken back from the signal itself.
  const unmark = () => {
    unmarkStarted(emailAccountId, markedAt).catch((error) =>
      logger.warn("Could not take the mark of the look back", { error }),
    );
  };
  signal?.addEventListener("abort", unmark, { once: true });

  try {
    await bulkProcessInboxEmails({
      emailAccount,
      provider,
      maxEmails: ONBOARDING_PROCESS_EMAILS_COUNT,
      skipArchive: true,
      skipDraftReplies: true,
      systemTypes: CONVERSATION_STATUS_TYPES,
      skipMailsWithResult: true,
      logger,
      signal,
    });
  } catch (error) {
    if (signal?.aborted) await unmarkStarted(emailAccountId, markedAt);
    throw error;
  } finally {
    signal?.removeEventListener("abort", unmark);
  }
}

async function hasOwnRule(emailAccountId: string) {
  const rule = await prisma.rule.findFirst({
    where: {
      emailAccountId,
      OR: [
        { systemType: null },
        { systemType: { notIn: CONVERSATION_STATUS_TYPES } },
        // A conversation rule that does more than label is set up by the owner.
        { actions: { some: { type: { not: ActionType.LABEL } } } },
      ],
    },
    select: { id: true },
  });
  return !!rule;
}

// The time of the mark when this call set it, otherwise null.
async function markStarted(emailAccountId: string) {
  const markedAt = new Date();
  const { count } = await prisma.emailAccount.updateMany({
    where: { id: emailAccountId, startRulesAt: null },
    data: { startRulesAt: markedAt },
  });
  return count === 1 ? markedAt : null;
}

// Only a mark that is still the look's own: one the person set since stays.
async function unmarkStarted(emailAccountId: string, markedAt: Date) {
  await prisma.emailAccount.updateMany({
    where: { id: emailAccountId, startRulesAt: markedAt },
    data: { startRulesAt: null },
  });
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

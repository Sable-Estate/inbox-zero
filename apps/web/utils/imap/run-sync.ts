import prisma from "@/utils/prisma";
import type { Logger } from "@/utils/logger";
import { createImapParts } from "@/utils/imap/create-provider";
import type { ImapNetwork } from "@/utils/imap/network";
import { ImapProvider } from "@/utils/imap/provider";
import { createPrismaSyncLease } from "@/utils/imap/sync-lease";
import {
  MAX_RULE_TRIES,
  syncImapMailbox,
  type SyncResult,
} from "@/utils/imap/sync";
import { processHistoryItem } from "@/utils/webhook/process-history-item";
import {
  getWebhookEmailAccount,
  validateWebhookAccount,
} from "@/utils/webhook/validate-webhook-account";
import { notifyMailboxChanged } from "@/utils/mailbox-push";

/**
 * Reads what changed in one IMAP mailbox and hands new mail to the same
 * processing the Gmail and Outlook webhooks use: rules, filing, reply
 * tracking and notifications.
 */
export async function runImapSync({
  emailAccountId,
  logger,
  network,
  deferRules,
}: {
  emailAccountId: string;
  logger: Logger;
  network?: ImapNetwork;
  /** Store new mail but leave it waiting; the next normal run takes it. */
  deferRules?: boolean;
}): Promise<SyncResult | { status: "skipped" }> {
  // Every way a run can end counts as a turn in the queue, so a mailbox that
  // keeps failing or being skipped does not hold up the others.
  await prisma.imapConnection.updateMany({
    where: { emailAccountId },
    data: { lastSyncAt: new Date() },
  });
  const emailAccount = await getWebhookEmailAccount(
    { id: emailAccountId },
    logger,
  );
  const validation = await validateWebhookAccount(emailAccount, logger);
  if (!validation.success) return { status: "skipped" };
  const { hasAutomationRules, hasAiAccess, matchingOnly } = validation.data;
  const validated = validation.data.emailAccount;

  const parts = await createImapParts({ emailAccountId, logger, network });
  const provider = new ImapProvider({
    mailbox: parts.mailbox,
    store: parts.store,
    settings: parts.settings,
    network,
    logger,
    ownerEmail: parts.ownerEmail,
    timeZone: parts.timeZone,
  });

  // Waiting mail is marked done only after its rules ran, so a run that ends
  // in between is taken up by the next one.
  const processWaiting = async (keepLease: () => Promise<boolean>) => {
    if (deferRules) return;
    for (const { messageId } of await parts.store.listRulesPending(
      PENDING_LIMIT,
    )) {
      if (!(await keepLease())) return;
      try {
        const message = await provider.getMessage(messageId);
        await processHistoryItem(
          { messageId, message, threadId: message.threadId },
          {
            provider,
            isNewMessage: true,
            emailAccount: { ...validated, account: { provider: "imap" } },
            hasAutomationRules,
            hasAiAccess,
            matchingOnly,
            rules: validated.rules,
            logger,
          },
        );
        await parts.store.finishRules(messageId, "ran", MAX_RULE_TRIES);
      } catch (error) {
        const gaveUp = await parts.store.finishRules(
          messageId,
          "failed",
          MAX_RULE_TRIES,
        );
        if (gaveUp) logger.warn("Gave up running rules on an IMAP message");
        else logger.error("Failed to process new IMAP message", { error });
      }
    }
  };

  const result = await syncImapMailbox({
    source: parts.source,
    mailbox: parts.mailbox,
    store: parts.store,
    lease: createPrismaSyncLease(emailAccountId),
    processWaiting,
    logger,
  });
  if (result.status !== "synced") return result;

  if (
    result.newMessageIds.length > 0 ||
    result.changedMessageIds.length > 0 ||
    result.removedMessageIds.length > 0
  ) {
    await notifyMailboxChanged({ emailAccountId, logger });
  }
  return result;
}

const PENDING_LIMIT = 100;

/**
 * Mailboxes the cron job reads, the one tried longest ago first. A mailbox
 * whose server asked us to slow down is left out until that time has passed.
 */
export async function listImapMailboxesToSync(limit = 200) {
  const rows = await prisma.imapConnection.findMany({
    where: {
      OR: [
        { syncBackoffUntil: null },
        { syncBackoffUntil: { lt: new Date() } },
      ],
      password: { not: null },
      emailAccount: { account: { disconnectedAt: null } },
    },
    orderBy: { lastSyncAt: { sort: "asc", nulls: "first" } },
    take: limit,
    select: { emailAccountId: true },
  });
  return rows.map((r) => r.emailAccountId);
}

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
}: {
  emailAccountId: string;
  logger: Logger;
  network?: ImapNetwork;
}): Promise<SyncResult | { status: "skipped" }> {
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

/** Mailboxes the cron job reads: every linked IMAP mailbox, oldest read first. */
export async function listImapMailboxesToSync(limit = 200) {
  const rows = await prisma.imapConnection.findMany({
    where: {
      password: { not: null },
      emailAccount: { account: { disconnectedAt: null } },
    },
    orderBy: { lastSyncAt: { sort: "asc", nulls: "first" } },
    take: limit,
    select: { emailAccountId: true },
  });
  return rows.map((r) => r.emailAccountId);
}

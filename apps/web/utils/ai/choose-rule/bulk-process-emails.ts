import type { SystemType } from "@/generated/prisma/enums";
import prisma from "@/utils/prisma";
import { createEmailProvider } from "@/utils/email/provider";
import { runRules } from "@/utils/ai/choose-rule/run-rules";
import type { Logger } from "@/utils/logger";
import type { EmailAccountForDrafting } from "@/utils/ai/choose-rule/choose-args";
import type { ParsedMessage } from "@/utils/types";

export async function bulkProcessInboxEmails({
  emailAccount,
  provider,
  maxEmails,
  skipArchive,
  skipDraftReplies,
  systemTypes,
  skipMailsWithResult,
  signal,
  logger: log,
}: {
  emailAccount: EmailAccountForDrafting;
  provider: string;
  maxEmails: number;
  skipArchive: boolean;
  skipDraftReplies?: boolean;
  systemTypes?: SystemType[];
  // Leaves out mails that already have a result, so a look that is run again
  // never does a mail twice.
  skipMailsWithResult?: boolean;
  // Asked before each mail: once aborted, no further mail is run and the
  // call throws.
  signal?: AbortSignal;
  logger: Logger;
}) {
  const logger = log.with({ module: "bulk-process-emails" });

  logger.info("Starting bulk inbox email processing");

  try {
    const emailProvider = await createEmailProvider({
      emailAccountId: emailAccount.id,
      provider,
      logger,
    });

    const [messages, rules] = await Promise.all([
      emailProvider.getInboxMessages(maxEmails),
      prisma.rule.findMany({
        where: {
          emailAccountId: emailAccount.id,
          enabled: true,
          ...(systemTypes ? { systemType: { in: systemTypes } } : {}),
        },
        include: {
          actions: true,
        },
      }),
    ]);

    if (messages.length === 0) {
      logger.info("No inbox emails to process");
      return;
    }

    if (rules.length === 0) {
      logger.info("No rules found");
      return;
    }

    const done = skipMailsWithResult
      ? await prisma.executedRule.findMany({
          where: {
            emailAccountId: emailAccount.id,
            messageId: { in: messages.map((m) => m.id) },
          },
          select: { messageId: true },
        })
      : [];
    const doneIds = new Set(done.map((d) => d.messageId));
    const uniqueMessages = getLatestMessagePerThread(messages).filter(
      (m) => !doneIds.has(m.id),
    );

    logger.info("Processing emails with rules", {
      ruleCount: rules.length,
      emailCount: uniqueMessages.length,
      totalFetched: messages.length,
    });

    let processedCount = 0;
    let errorCount = 0;

    for (const message of uniqueMessages) {
      signal?.throwIfAborted();
      try {
        await runRules({
          provider: emailProvider,
          message,
          rules,
          emailAccount,
          isTest: false,
          modelType: "economy",
          logger,
          skipArchive,
          skipDraftReplies,
          signal,
        });
        processedCount++;
      } catch (error) {
        errorCount++;
        logger.error("Error processing email", {
          messageId: message.id,
          error,
        });
        // Continue processing other emails even if one fails
      }
    }

    logger.info("Completed bulk email processing", {
      processedCount,
      errorCount,
      totalEmails: uniqueMessages.length,
    });
  } catch (error) {
    if (signal?.aborted) throw error;
    logger.error("Failed to process emails", { error });
  }
}

function getLatestMessagePerThread(messages: ParsedMessage[]): ParsedMessage[] {
  const latestByThread = new Map<string, ParsedMessage>();

  for (const message of messages) {
    const existing = latestByThread.get(message.threadId);
    if (
      !existing ||
      new Date(message.date || 0) > new Date(existing.date || 0)
    ) {
      latestByThread.set(message.threadId, message);
    }
  }

  return Array.from(latestByThread.values());
}

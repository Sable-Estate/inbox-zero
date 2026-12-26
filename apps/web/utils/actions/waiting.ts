"use server";

import { actionClient } from "@/utils/actions/safe-action";
import {
  finishWaitingBody,
  followUpBody,
  followUpTextBody,
  undoFinishWaitingBody,
} from "@/utils/actions/waiting.validation";
import prisma from "@/utils/prisma";
import { SafeError } from "@/utils/error";
import { createEmailProvider } from "@/utils/email/provider";
import { decideWaiting } from "@/utils/today/waiting-state";
import { shouldSkipAutoDraft } from "@/utils/auto-draft";
import { getEmailAccountWithAi } from "@/utils/user/get";
import { writeFollowUpText } from "@/utils/follow-up/generate-draft";
import { renderEmailTextWithSafeLinks } from "@/utils/email/render-safe-links";
import { sortByInternalDate } from "@/utils/date";
import { ThreadTrackerType } from "@/generated/prisma/enums";

/** "Done": the person no longer waits on this email, and no reminder follows. */
export const finishWaitingAction = actionClient
  .metadata({ name: "finishWaiting" })
  .inputSchema(finishWaitingBody)
  .action(async ({ ctx: { emailAccountId }, parsedInput: { threadId } }) => {
    const open = await prisma.threadTracker.findMany({
      where: {
        emailAccountId,
        threadId,
        type: ThreadTrackerType.AWAITING,
        resolved: false,
      },
      select: { id: true, followUpAppliedAt: true },
    });
    if (!open.length) return { changes: [] };

    const now = new Date();
    const ids = open.map((tracker) => tracker.id);
    const unmarked = open
      .filter((tracker) => !tracker.followUpAppliedAt)
      .map((tracker) => tracker.id);
    // One step: a half-finished "Done" would hide the row with no way back.
    const [resolved] = await prisma.$transaction([
      prisma.threadTracker.updateMany({
        where: { id: { in: ids }, emailAccountId, resolved: false },
        data: { resolved: true },
      }),
      prisma.threadTracker.updateMany({
        where: {
          id: { in: unmarked },
          emailAccountId,
          followUpAppliedAt: null,
        },
        data: { followUpAppliedAt: now },
      }),
    ]);
    // Another press or tab finished it between the read and the write.
    if (!resolved?.count) return { changes: [] };

    return {
      changes: open.map((tracker) => ({
        id: tracker.id,
        followUpAppliedAt: tracker.followUpAppliedAt ? null : now.toISOString(),
      })),
    };
  });

/** Puts back exactly what "Done" changed, unless an answer has come in since. */
export const undoFinishWaitingAction = actionClient
  .metadata({ name: "undoFinishWaiting" })
  .inputSchema(undoFinishWaitingBody)
  .action(
    async ({
      ctx: { emailAccountId, emailAccount: own, provider, logger },
      parsedInput: { threadId, messageId, changes },
    }) => {
      const thread = await readThread({
        emailAccountId,
        provider,
        threadId,
        logger,
      });
      const waiting = decideWaiting({
        messages: thread.messages,
        trackedMessageId: messageId,
        ownEmail: own.email,
      });
      if (!waiting || waiting.fromOthers || waiting.message.id !== messageId)
        throw new SafeError("An answer has come in since, so this stays done.");

      const scope = { emailAccountId, threadId, resolved: true };
      const filled = changes.filter((change) => change.followUpAppliedAt);
      const untouched = changes.filter((change) => !change.followUpAppliedAt);
      // One step: a failing entry must not leave the others half restored.
      const results = await prisma.$transaction([
        ...filled.map((change) =>
          prisma.threadTracker.updateMany({
            where: {
              ...scope,
              id: change.id,
              followUpAppliedAt: new Date(change.followUpAppliedAt as string),
            },
            data: { resolved: false, followUpAppliedAt: null },
          }),
        ),
        ...(untouched.length
          ? [
              prisma.threadTracker.updateMany({
                where: {
                  ...scope,
                  id: { in: untouched.map((change) => change.id) },
                },
                data: { resolved: false },
              }),
            ]
          : []),
      ]);
      const restored = results.reduce(
        (sum, result) => sum + (result?.count ?? 0),
        0,
      );
      if (changes.length && restored < changes.length)
        throw new SafeError("This could not be undone any more.");
    },
  );

/**
 * Everything the follow-up window needs except the text: the email to answer,
 * or why there is nothing to follow up. No model is asked.
 */
export const prepareFollowUpAction = actionClient
  .metadata({ name: "prepareFollowUp" })
  .inputSchema(followUpBody)
  .action(
    async ({
      ctx: { emailAccountId, emailAccount: own, provider, logger },
      parsedInput: { threadId },
    }) => {
      const open = await prisma.threadTracker.findMany({
        where: {
          emailAccountId,
          threadId,
          type: ThreadTrackerType.AWAITING,
          resolved: false,
        },
        orderBy: { sentAt: "desc" },
        select: { messageId: true, followUpDraftId: true },
      });
      if (!open.length) return { status: "answered" as const };

      const client = await openProvider({ emailAccountId, provider, logger });
      const thread = await client.getThread(threadId);
      const waiting = decideWaiting({
        messages: thread.messages,
        trackedMessageId: open[0].messageId,
        ownEmail: own.email,
      });
      if (!waiting || waiting.fromOthers)
        return { status: "answered" as const };

      // The reminders already wrote a draft: it is opened with the conversation.
      // A draft the person deleted since does not count.
      const draftId = open.find(
        (tracker) => tracker.followUpDraftId,
      )?.followUpDraftId;
      if (draftId && (await client.getDraft(draftId).catch(() => null)))
        return { status: "draft-exists" as const };

      const message = thread.messages.find(
        (item) => item.id === waiting.message.id,
      );
      if (!message) return { status: "answered" as const };
      return { status: "ready" as const, message };
    },
  );

/** The text of a follow-up, written now because the person pressed the button. */
export const draftFollowUpTextAction = actionClient
  .metadata({ name: "draftFollowUpText" })
  .inputSchema(followUpTextBody)
  .action(
    async ({
      ctx: { emailAccountId, provider, logger },
      parsedInput: { threadId, messageId },
    }) => {
      if (shouldSkipAutoDraft({ logger, source: "waiting-follow-up" }))
        return { html: null };
      const emailAccount = await getEmailAccountWithAi({ emailAccountId });
      if (!emailAccount) throw new SafeError("Account not found");

      const thread = await readThread({
        emailAccountId,
        provider,
        threadId,
        logger,
      });
      const waiting = decideWaiting({
        messages: thread.messages,
        trackedMessageId: messageId,
        ownEmail: emailAccount.email,
      });
      if (!waiting || waiting.fromOthers) return { html: null };

      const text = await writeFollowUpText({
        threadMessages: [...thread.messages].sort(sortByInternalDate()),
        emailAccount,
      });
      const settings = await prisma.emailAccount.findUnique({
        where: { id: emailAccountId },
        select: { allowHiddenAiDraftLinks: true },
      });
      return {
        html: renderEmailTextWithSafeLinks(text, {
          allowHiddenLinks: settings?.allowHiddenAiDraftLinks ?? false,
        }),
      };
    },
  );

async function openProvider({
  emailAccountId,
  provider,
  logger,
}: {
  emailAccountId: string;
  provider: string;
  logger: Parameters<typeof createEmailProvider>[0]["logger"];
}) {
  return createEmailProvider({ emailAccountId, provider, logger });
}

async function readThread(options: {
  emailAccountId: string;
  provider: string;
  threadId: string;
  logger: Parameters<typeof createEmailProvider>[0]["logger"];
}) {
  const client = await openProvider(options);
  return client.getThread(options.threadId);
}

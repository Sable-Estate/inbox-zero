"use server";

import { z } from "zod";
import { actionClient } from "@/utils/actions/safe-action";
import { SafeError } from "@/utils/error";
import { createEmailProvider } from "@/utils/email/provider";
import { copyDraftToMailbox } from "@/utils/email/move-draft";
import prisma from "@/utils/prisma";

const moveComposeDraftBody = z.object({
  draftId: z.string().min(1),
  targetEmailAccountId: z.string().min(1),
  content: z.object({
    to: z.string(),
    cc: z.string().optional(),
    bcc: z.string().optional(),
    from: z.string().optional(),
    subject: z.string().max(10_000),
    messageHtml: z.string(),
    replyHeaders: z
      .object({
        headerMessageId: z.string().min(1),
        references: z.string().optional(),
      })
      .optional(),
  }),
});

export const moveComposeDraftAction = actionClient
  .metadata({ name: "moveComposeDraft" })
  .inputSchema(moveComposeDraftBody)
  .action(
    async ({
      ctx: { emailAccountId, provider: sourceProviderName, userId, logger },
      parsedInput: { draftId, targetEmailAccountId, content },
    }) => {
      // The mailbox the draft moves to must belong to the same person.
      const target = await prisma.emailAccount.findFirst({
        where: { id: targetEmailAccountId, account: { userId } },
        select: { account: { select: { provider: true } } },
      });
      if (!target) throw new SafeError("Unauthorized");

      const [source, destination] = await Promise.all([
        createEmailProvider({
          emailAccountId,
          provider: sourceProviderName,
          logger,
        }),
        createEmailProvider({
          emailAccountId: targetEmailAccountId,
          provider: target.account.provider,
          logger,
        }),
      ]);
      const targetDraftId = await copyDraftToMailbox({
        source,
        target: destination,
        draftId,
        content,
      });
      // The copy already stands complete; a failed delete must not undo it.
      const sourceDraftDeleted = await source
        .deleteDraft(draftId)
        .catch(() => false);
      return { targetDraftId, failedAttachments: [], sourceDraftDeleted };
    },
  );

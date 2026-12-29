import { z } from "zod";
import { createMcpEmailProvider } from "@/utils/mcp/mailbox-budget";
import { draftAttachmentKeys } from "@/utils/email/compose-draft";
import { resolveMcpEmailAccount } from "@/utils/mcp/account-selection";
import { mcpAccountSelectorShape } from "@/utils/mcp/email-tools";
import { validateRecipients } from "@/utils/mcp/recipients";
import {
  confirmOrPreview,
  firstLines,
  describeHeldSend,
  holdAiSend,
} from "@/utils/mcp/send-confirmation";
import { scheduleEmail } from "@/utils/scheduled-email/service";
import { ensureEmailSendingEnabled } from "@/utils/mail";
import { textToHtmlParagraphs } from "@/utils/string";
import type { Logger } from "@/utils/logger";

export const sendDraftInputShape = {
  ...mcpAccountSelectorShape,
  draftId: z
    .string()
    .trim()
    .min(1)
    .describe("Draft ID returned by create_draft."),
  mutationId: z
    .string()
    .uuid()
    .optional()
    .describe("Reuse the same value when retrying a send."),
  confirmationId: z
    .string()
    .uuid()
    .optional()
    .describe(
      "Leave empty on the first call: nothing is sent and you get a preview and a confirmationId. After the user agrees, call again with the same draftId and this id. If the draft changed in between, you get a new preview instead.",
    ),
  sendAt: z
    .string()
    .datetime({ offset: true })
    .optional()
    .describe(
      "ISO 8601 time with offset (e.g. 2026-12-25T09:00:00-05:00) to send later instead of now. Must be in the future. The email is held and sent at that time; list_scheduled_sends shows it and cancel_scheduled_send stops it.",
    ),
};

export async function sendDraftForMcp({
  userId,
  draftId,
  mutationId,
  confirmationId,
  sendAt,
  emailAccountId,
  emailAddress,
  logger,
}: {
  userId: string;
  draftId: string;
  mutationId?: string;
  confirmationId?: string;
  sendAt?: string;
  emailAccountId?: string;
  emailAddress?: string;
  logger: Logger;
}) {
  ensureEmailSendingEnabled();
  // Checked first, so a bad time is refused before anything is read.
  const sendAtDate = sendAt ? new Date(sendAt) : undefined;
  if (sendAtDate && !(sendAtDate.getTime() > Date.now()))
    throw new Error("sendAt must be a time in the future.");
  const emailAccount = await resolveMcpEmailAccount({
    userId,
    emailAccountId,
    emailAddress,
  });
  const provider = await createMcpEmailProvider({
    emailAccountId: emailAccount.id,
    provider: emailAccount.provider,
    logger,
  });
  const draft = await provider.getDraft(draftId);
  if (!draft) throw new Error("Draft not found in the selected mailbox.");
  if (!draft.headers.to?.trim()) throw new Error("Draft has no recipient.");
  validateRecipients(draft.headers.to, draft.headers.cc, draft.headers.bcc);
  const attachments =
    (await provider.getDraftAttachments(draftId))?.attachments ?? [];
  const messageHtml =
    draft.textHtml || textToHtmlParagraphs(draft.textPlain ?? "");

  const outcome = await confirmOrPreview({
    userId,
    confirmationId,
    binding: [
      "send_draft",
      emailAccount.id,
      draftId,
      draft.headers.to,
      draft.headers.cc,
      draft.headers.bcc,
      draft.subject,
      messageHtml,
      draftAttachmentKeys(attachments),
      sendAt,
    ],
    mutationId,
    describe: (id) =>
      describeHeldSend({
        emailAccountId: emailAccount.id,
        provider: emailAccount.provider,
        mutationId: id,
        logger,
      }),
    preview: {
      from: emailAccount.email,
      to: draft.headers.to,
      cc: draft.headers.cc || undefined,
      bcc: draft.headers.bcc || undefined,
      subject: draft.subject,
      firstLines: firstLines(draft.textPlain ?? ""),
      attachments: attachments.map((a) => a.filename),
      sendTime: sendAt ?? "now (after a 10 second undo window)",
    },
    send: async (id) => {
      const email = {
        to: draft.headers.to ?? "",
        cc: draft.headers.cc || undefined,
        bcc: draft.headers.bcc || undefined,
        subject: draft.subject,
        messageHtml,
        providerDraftId: draftId,
        confirmedAttachments: draftAttachmentKeys(attachments),
      };
      if (sendAtDate) {
        await scheduleEmail(emailAccount.id, {
          clientMutationId: id,
          threadId: draft.threadId ?? null,
          messageIds: [],
          email,
          sendAt: sendAtDate.toISOString(),
          remindAt: null,
        });
        // The same shape a repeated call answers with.
        return describeHeldSend({
          emailAccountId: emailAccount.id,
          provider: emailAccount.provider,
          mutationId: id,
          logger,
        });
      }
      // The draft itself goes out, so every attachment goes with it.
      return holdAiSend({
        emailAccountId: emailAccount.id,
        provider: emailAccount.provider,
        mutationId: id,
        threadId: draft.threadId ?? null,
        messageIds: [],
        email,
        logger,
      });
    },
  });
  if (!outcome.sent) return { emailAccount, draftId, ...outcome };
  return {
    emailAccount,
    draftId,
    confirmationId: outcome.confirmationId,
    repeat: outcome.repeat,
    ...outcome.result,
  };
}

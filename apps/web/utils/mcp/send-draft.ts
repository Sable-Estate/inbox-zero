import { z } from "zod";
import { createEmailProvider } from "@/utils/email/provider";
import { executeDurableEmailSend } from "@/utils/email/durable-email-send";
import { extractEmailAddress, splitRecipientList } from "@/utils/email";
import { resolveMcpEmailAccount } from "@/utils/mcp/account-selection";
import { mcpAccountSelectorShape } from "@/utils/mcp/email-tools";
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
  confirmRecipients: z
    .string()
    .trim()
    .min(1)
    .describe(
      "Every recipient of the draft (To, Cc and Bcc), comma-separated. Must match the draft exactly, as a guard against sending the wrong draft.",
    ),
  mutationId: z
    .string()
    .uuid()
    .optional()
    .describe("Reuse the same value (with queuedAt) when retrying a send."),
  queuedAt: z.number().int().nonnegative().optional(),
  sendAt: z
    .string()
    .datetime({ offset: true })
    .optional()
    .describe(
      "ISO 8601 time with offset (e.g. 2026-12-25T09:00:00-05:00) to send later instead of now. Must be in the future. The email is held and sent at that time; list_scheduled_sends shows it and cancel_scheduled_send stops it.",
    ),
};

function addressSet(...values: Array<string | undefined>) {
  const set = new Set<string>();
  for (const value of values) {
    for (const part of splitRecipientList(value ?? "")) {
      const address = extractEmailAddress(part).trim().toLowerCase();
      if (!z.email().safeParse(address).success)
        throw new Error("Enter valid recipient email addresses.");
      set.add(address);
    }
  }
  return set;
}

export async function sendDraftForMcp({
  userId,
  draftId,
  confirmRecipients,
  mutationId,
  queuedAt,
  sendAt,
  emailAccountId,
  emailAddress,
  logger,
}: {
  userId: string;
  draftId: string;
  confirmRecipients: string;
  mutationId?: string;
  queuedAt?: number;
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
  const provider = await createEmailProvider({
    emailAccountId: emailAccount.id,
    provider: emailAccount.provider,
    logger,
  });
  const draft = await provider.getDraft(draftId);
  if (!draft) throw new Error("Draft not found in the selected mailbox.");

  const actual = addressSet(
    draft.headers.to,
    draft.headers.cc,
    draft.headers.bcc,
  );
  if (!addressSet(draft.headers.to).size)
    throw new Error("Draft has no recipient.");
  const expected = addressSet(confirmRecipients);
  if (
    expected.size !== actual.size ||
    ![...expected].every((address) => actual.has(address))
  )
    throw new Error("confirmRecipients does not match the draft's recipients.");

  if (sendAtDate) {
    const row = await scheduleEmail(emailAccount.id, {
      clientMutationId: mutationId ?? crypto.randomUUID(),
      threadId: draft.threadId ?? null,
      messageIds: [],
      email: {
        to: draft.headers.to ?? "",
        cc: draft.headers.cc || undefined,
        bcc: draft.headers.bcc || undefined,
        subject: draft.subject,
        messageHtml:
          draft.textHtml || textToHtmlParagraphs(draft.textPlain ?? ""),
        providerDraftId: draftId,
      },
      sendAt: sendAtDate.toISOString(),
      remindAt: null,
    });
    return {
      emailAccount,
      draftId,
      sent: false,
      scheduled: true,
      scheduledEmailId: row.id,
      sendAt: row.sendAt.toISOString(),
    };
  }

  // The durable path rebuilds the message from the draft's text, which would
  // leave attachments behind. A draft with files is sent as the mailbox holds
  // it, so every attachment goes out with it.
  const draftAttachments = await provider.getDraftAttachments(draftId);
  if (draftAttachments?.attachments.length) {
    const result = await provider.sendDraft(draftId);
    return {
      emailAccount,
      draftId,
      sent: true,
      status: "applied" as const,
      messageId: result.messageId,
      threadId: result.threadId,
      attachmentCount: draftAttachments.attachments.length,
    };
  }

  const messageHtml =
    draft.textHtml || textToHtmlParagraphs(draft.textPlain ?? "");

  const outcome = await executeDurableEmailSend({
    emailAccountId: emailAccount.id,
    provider: emailAccount.provider,
    logger,
    getEmailProvider: async () => provider,
    input: {
      mutationId: mutationId ?? crypto.randomUUID(),
      queuedAt: queuedAt ?? Date.now(),
      threadId: draft.threadId ?? null,
      messageIds: [],
      email: {
        to: draft.headers.to ?? "",
        cc: draft.headers.cc || undefined,
        bcc: draft.headers.bcc || undefined,
        subject: draft.subject,
        messageHtml,
        providerDraftId: draftId,
      },
    },
  });

  const sent =
    outcome.status === "applied" || outcome.status === "already_applied";
  return { emailAccount, draftId, sent, ...outcome };
}

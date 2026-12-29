import { z } from "zod";
import { resolveMcpEmailAccount } from "@/utils/mcp/account-selection";
import { mcpAccountSelectorShape } from "@/utils/mcp/email-tools";
import {
  cancelScheduledEmail,
  listUpcomingScheduledEmails,
} from "@/utils/scheduled-email/service";

export const cancelScheduledSendInputShape = {
  ...mcpAccountSelectorShape,
  scheduledEmailId: z
    .string()
    .trim()
    .min(1)
    .describe("Id from list_scheduled_sends or from send_draft with sendAt."),
};

export async function listScheduledSendsForMcp({
  userId,
  emailAccountId,
  emailAddress,
}: {
  userId: string;
  emailAccountId?: string;
  emailAddress?: string;
}) {
  const emailAccount = await resolveMcpEmailAccount({
    userId,
    emailAccountId,
    emailAddress,
  });
  const { scheduledEmails } = await listUpcomingScheduledEmails(
    emailAccount.id,
  );
  return {
    emailAccount,
    scheduledSends: scheduledEmails.map((row) => ({
      scheduledEmailId: row.id,
      status: row.status,
      sendAt: row.sendAt.toISOString(),
      to: row.to,
      subject: row.subject,
      error: row.error,
    })),
  };
}

export async function cancelScheduledSendForMcp({
  userId,
  scheduledEmailId,
  emailAccountId,
  emailAddress,
}: {
  userId: string;
  scheduledEmailId: string;
  emailAccountId?: string;
  emailAddress?: string;
}) {
  const emailAccount = await resolveMcpEmailAccount({
    userId,
    emailAccountId,
    emailAddress,
  });
  await cancelScheduledEmail(emailAccount.id, scheduledEmailId);
  return { emailAccount, scheduledEmailId, cancelled: true };
}

import "server-only";
import prisma from "@/utils/prisma";
import { toAbsoluteUrl } from "@/utils/branding";
import { sentMessageOpenPath } from "./sent-message-open";
import { createSentMessageOpenToken } from "./sent-message-open.server";
import { isSentMessageOpenTrackingOn } from "./sent-message-open-tracking";

/**
 * The picture address an add-in puts into mail written in the mail app, or
 * null when read status is off or the mailbox is unknown. Nothing is saved: the
 * token names its mailbox, and the row appears when the sent mail arrives.
 */
export async function issueSentMessageOpenAddress(emailAccountId: string) {
  const account = await prisma.emailAccount.findUnique({
    where: { id: emailAccountId },
    select: {
      sentMessageOpenTrackingChoice: true,
      user: { select: { email: true } },
      account: { select: { disconnectedAt: true } },
    },
  });
  if (!account || account.account?.disconnectedAt) return null;
  if (
    !isSentMessageOpenTrackingOn({
      chosen: account.sentMessageOpenTrackingChoice,
      userEmail: account.user?.email,
    })
  ) {
    return null;
  }
  return toAbsoluteUrl(
    sentMessageOpenPath(createSentMessageOpenToken(emailAccountId)),
  );
}

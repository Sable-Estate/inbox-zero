import prisma from "@/utils/prisma";
import { SafeError } from "@/utils/error";
import { createEmailProvider } from "@/utils/email/provider";
import type { Logger } from "@/utils/logger";

export const FORWARD_FROM_OTHER_MESSAGE =
  "A forward can't be sent from another mailbox yet. Nothing was sent.";

export function assertSendFromLetter(email: {
  sendFrom?: unknown;
  replyToEmail?: { forwardedMessageId?: string } | null;
}) {
  if (email.sendFrom && email.replyToEmail?.forwardedMessageId)
    throw new SafeError(FORWARD_FROM_OTHER_MESSAGE);
}

export function signInAgainMessage(address: string) {
  return `Sign in to ${address} again to send from it.`;
}

/**
 * The mailbox a letter leaves from, once it is known to belong to the same
 * user as the mailbox that holds the email and to be signed in. Checked when
 * the letter is held or scheduled and again when it leaves.
 */
export async function getSendFromMailbox({
  homeEmailAccountId,
  sendFromEmailAccountId,
}: {
  homeEmailAccountId: string;
  sendFromEmailAccountId: string;
}) {
  const [home, chosen] = await Promise.all([
    prisma.emailAccount.findUnique({
      where: { id: homeEmailAccountId },
      select: { userId: true },
    }),
    prisma.emailAccount.findUnique({
      where: { id: sendFromEmailAccountId },
      select: {
        id: true,
        email: true,
        userId: true,
        account: { select: { provider: true, disconnectedAt: true } },
      },
    }),
  ]);
  if (!home || !chosen || chosen.userId !== home.userId)
    throw new SafeError("You can only send from your own mailboxes.");
  if (chosen.account.disconnectedAt)
    throw new SafeError(signInAgainMessage(chosen.email));
  return {
    emailAccountId: chosen.id,
    address: chosen.email,
    provider: chosen.account.provider,
  };
}

export async function createSendFromProvider({
  mailbox,
  logger,
}: {
  mailbox: Awaited<ReturnType<typeof getSendFromMailbox>>;
  logger: Logger;
}) {
  return createEmailProvider({
    emailAccountId: mailbox.emailAccountId,
    provider: mailbox.provider,
    logger,
  });
}

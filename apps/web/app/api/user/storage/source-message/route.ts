import { NextResponse } from "next/server";
import { z } from "zod";
import { withAuth } from "@/utils/middleware";
import prisma from "@/utils/prisma";

export type GetStorageSourceMessageResponse = {
  message: Awaited<ReturnType<typeof getData>>;
};

const querySchema = z.object({
  messageId: z.string().trim().min(1),
  emailAccountId: z.string().trim().min(1),
});

/**
 * The email a saved attachment came with, read from the person's own
 * EmailMessage row. Scoped to the user's own mailbox; another person's message
 * is never returned. No provider call is made.
 */
export const GET = withAuth("user/storage/source-message", async (request) => {
  const { userId } = request.auth;
  const params = new URL(request.url).searchParams;
  const parsed = querySchema.safeParse({
    messageId: params.get("messageId"),
    emailAccountId: params.get("emailAccountId"),
  });
  if (!parsed.success) return NextResponse.json({ message: null });
  const message = await getData({ userId, ...parsed.data });
  return NextResponse.json({ message });
});

async function getData({
  userId,
  messageId,
  emailAccountId,
}: {
  userId: string;
  messageId: string;
  emailAccountId: string;
}) {
  const row = await prisma.emailMessage.findFirst({
    where: { messageId, emailAccountId, emailAccount: { userId } },
    select: {
      from: true,
      fromName: true,
      date: true,
      threadId: true,
      messageId: true,
      emailAccountId: true,
      emailAccount: { select: { email: true, mailboxName: true } },
    },
  });
  if (!row) return null;
  return {
    sender: row.fromName || row.from,
    senderEmail: row.from,
    date: row.date,
    threadId: row.threadId,
    messageId: row.messageId,
    emailAccountId: row.emailAccountId,
    mailbox: row.emailAccount.mailboxName || row.emailAccount.email,
    mailboxEmail: row.emailAccount.email,
  };
}

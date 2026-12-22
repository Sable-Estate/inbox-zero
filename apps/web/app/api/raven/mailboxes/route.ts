import { NextResponse } from "next/server";
import prisma from "@/utils/prisma";
import { withAuth } from "@/utils/middleware";
import { getConnectedEmailAccounts } from "@/utils/email/connected-accounts";

// Matches Raven's LIMITS.mailboxes.
const MAX_MAILBOXES = 50;

export type RavenMailboxesResponse = {
  mailboxes: { emailAccountId: string; email: string; provider: string }[];
  truncated: boolean;
};

export const GET = withAuth("raven/mailboxes", async (request) => {
  const { userId } = request.auth;

  const link = await prisma.sharedPersonLink.findUnique({
    where: { userId },
    select: { ravenPersonId: true },
  });
  if (!link?.ravenPersonId) {
    return NextResponse.json({ error: "Not linked to Raven" }, { status: 404 });
  }

  const accounts = await getConnectedEmailAccounts({ userId });

  return NextResponse.json({
    mailboxes: accounts.slice(0, MAX_MAILBOXES).map((account) => ({
      emailAccountId: account.id,
      email: account.email,
      provider: account.provider,
    })),
    truncated: accounts.length > MAX_MAILBOXES,
  } satisfies RavenMailboxesResponse);
});

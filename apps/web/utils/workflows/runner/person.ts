import prisma from "@/utils/prisma";
import { isMailLink } from "@/utils/engine/identity";
import type { EngineClaimSubject } from "@/utils/engine/claim";
import type { ItemFilterContext } from "@/utils/workflows/runner/new-item";

export type Mailbox = {
  connectionId: string;
  emailAccountId: string;
  email: string;
  provider: "google" | "microsoft";
};

export type PersonContext = {
  personId: string;
  userId: string;
  subject: EngineClaimSubject;
  // Active connections of this person, by engine connection id.
  connections: Map<string, { source: string; sourceRowId: string }>;
  mailboxes: Mailbox[];
  filter: ItemFilterContext;
};

// What an engine id means on our side: the person, their active links, their
// mailboxes. Null when the person is gone or retired.
export async function loadPerson(
  personId: string,
): Promise<PersonContext | null> {
  const person = await prisma.enginePerson.findFirst({
    where: { id: personId, retiredAt: null },
  });
  if (!person) return null;
  const rows = await prisma.engineConnection.findMany({
    where: { personId, retiredAt: null },
    select: { id: true, source: true, sourceRowId: true },
  });
  const mailRows = rows.filter((r) => isMailLink(r.source));
  const accounts = await prisma.emailAccount.findMany({
    where: {
      id: { in: mailRows.map((r) => r.sourceRowId) },
      userId: person.userId,
    },
    select: { id: true, email: true, account: { select: { provider: true } } },
  });
  const mailboxes: Mailbox[] = [];
  for (const row of mailRows) {
    const account = accounts.find((a) => a.id === row.sourceRowId);
    if (!account) continue;
    mailboxes.push({
      connectionId: row.id,
      emailAccountId: account.id,
      email: account.email,
      provider:
        account.account?.provider === "microsoft" ? "microsoft" : "google",
    });
  }
  const chatRows = rows.filter(
    (r) => r.source === "slack" || r.source === "teams",
  );
  const chats = chatRows.length
    ? await prisma.chatReadConnection.findMany({
        where: {
          id: { in: chatRows.map((r) => r.sourceRowId) },
          emailAccount: { userId: person.userId },
        },
        select: { providerUserId: true },
      })
    : [];
  return {
    personId,
    userId: person.userId,
    subject: { personId, orgId: person.orgId },
    connections: new Map(
      rows.map((r) => [r.id, { source: r.source, sourceRowId: r.sourceRowId }]),
    ),
    mailboxes,
    filter: {
      ownAddresses: new Set(mailboxes.map((m) => m.email.toLowerCase())),
      ownChatUserIds: new Set(
        chats.flatMap((c) => (c.providerUserId ? [c.providerUserId] : [])),
      ),
    },
  };
}

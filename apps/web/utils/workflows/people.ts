import { listSubjects } from "@/utils/engine/client";
import { getEngineConfig } from "@/utils/engine/config";
import { getSubject, listPersonTags } from "@/utils/engine/tags/apply";
import prisma from "@/utils/prisma";

export type Mailbox = {
  connectionId: string;
  source: string;
  emailAccountId: string;
  email: string;
};

export type WorkflowOptions = {
  // The open mailbox first.
  mailboxes: Mailbox[];
  tags: { id: string; name: string }[];
  projects: { id: string; name: string }[];
  sources: string[];
  hasOrganization: boolean;
};

export async function listMailboxes(
  userId: string,
  openEmailAccountId?: string,
): Promise<Mailbox[]> {
  const person = await prisma.enginePerson.findFirst({
    where: { userId, retiredAt: null },
    select: { id: true },
  });
  if (!person) return [];
  const connections = await prisma.engineConnection.findMany({
    where: {
      personId: person.id,
      retiredAt: null,
      signedOut: false,
      source: { in: ["gmail", "microsoft_mail"] },
    },
    select: { id: true, source: true, sourceRowId: true },
  });
  const accounts = await prisma.emailAccount.findMany({
    where: {
      id: { in: connections.map((c) => c.sourceRowId) },
      account: { userId },
    },
    select: { id: true, email: true },
  });
  const mailboxes = connections.flatMap((connection) => {
    const account = accounts.find((a) => a.id === connection.sourceRowId);
    if (!account) return [];
    return [
      {
        connectionId: connection.id,
        source: connection.source,
        emailAccountId: account.id,
        email: account.email,
      },
    ];
  });
  return mailboxes.sort(
    (a, b) =>
      Number(b.emailAccountId === openEmailAccountId) -
        Number(a.emailAccountId === openEmailAccountId) ||
      a.email.localeCompare(b.email),
  );
}

// Which kinds of apps are linked, for the words-to-workflow call and the
// "app" choice of a new-item start.
export async function listLinkedSources(userId: string): Promise<string[]> {
  const person = await prisma.enginePerson.findFirst({
    where: { userId, retiredAt: null },
    select: { id: true },
  });
  if (!person) return [];
  const connections = await prisma.engineConnection.findMany({
    where: { personId: person.id, retiredAt: null, signedOut: false },
    select: { source: true },
    distinct: ["source"],
  });
  return connections.map((c) => c.source).sort();
}

export async function getWorkflowOptions(
  userId: string,
  openEmailAccountId?: string,
): Promise<WorkflowOptions> {
  const subject = getEngineConfig() ? await getSubject(userId) : null;
  const [mailboxes, sources, tags, projects] = await Promise.all([
    listMailboxes(userId, openEmailAccountId),
    listLinkedSources(userId),
    listPersonTags(userId).catch(() => []),
    subject
      ? listSubjects(subject)
          .then((r) => r.subjects.filter((s) => !s.archived))
          .catch(() => [])
      : [],
  ]);
  return {
    mailboxes,
    sources,
    tags: tags.map(({ id, name }) => ({ id, name })),
    projects: projects.map(({ id, name }) => ({ id, name })),
    hasOrganization: !!subject && !subject.orgId.startsWith("private-"),
  };
}

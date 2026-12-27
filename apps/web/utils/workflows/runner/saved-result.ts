import { fileConnectionKey } from "@/utils/engine/store-feeds/files";
import type { EngineSource } from "@/utils/engine/types";
import { saveOutput } from "@/utils/outputs/save-output";
import type { ResolvedOutputSource } from "@/utils/outputs/types";
import { prefixPath } from "@/utils/path";
import prisma from "@/utils/prisma";
import { isMailItem, mailboxOfItem } from "@/utils/workflows/runner/mail";
import type { PersonContext } from "@/utils/workflows/runner/person";
import type { ItemRef } from "@/utils/workflows/runner/state";

const TITLE_LENGTH = 60;

// Keeps a text a step made as a saved output, with the items it came from as
// its sources and a short title taken from the text itself.
export async function saveResult({
  person,
  engineRunId,
  stepId,
  text,
  subject,
  items,
  appName = "Workflow",
}: {
  person: PersonContext;
  engineRunId: string;
  stepId: string;
  text: string;
  subject?: string;
  items: ItemRef[];
  appName?: string;
}) {
  return saveOutput({
    userId: person.userId,
    requestKey: `workflow:${engineRunId}:${stepId}`,
    title: titleOf(text, subject),
    text,
    appName,
    madeAt: new Date(),
    restore: false,
    sources: await sourcesOf(person, items),
  });
}

function titleOf(text: string, subject?: string) {
  const line =
    subject?.trim() ||
    text
      .split("\n")
      .map((l) => l.trim())
      .find(Boolean) ||
    "Workflow result";
  return line.length > TITLE_LENGTH
    ? `${line.slice(0, TITLE_LENGTH - 1).trimEnd()}…`
    : line;
}

async function sourcesOf(
  person: PersonContext,
  items: ItemRef[],
): Promise<ResolvedOutputSource[]> {
  const sources: ResolvedOutputSource[] = [];
  for (const item of items) {
    const source = isMailItem(item)
      ? mailSource(person, item)
      : item.source === "slack" || item.source === "teams"
        ? await chatSource(person, item)
        : item.kind === "file"
          ? await fileSource(person, item)
          : null;
    if (source) sources.push(source);
  }
  return sources;
}

function mailSource(
  person: PersonContext,
  item: ItemRef,
): ResolvedOutputSource | null {
  const mailbox = mailboxOfItem(person, item);
  if (!mailbox) return null;
  return {
    kind: "EMAIL",
    emailAccountId: mailbox.emailAccountId,
    messageId: item.itemId,
    threadId: item.threadId ?? null,
    conversationId: null,
    fileId: null,
    title: item.title ?? null,
    link: item.threadId
      ? prefixPath(
          mailbox.emailAccountId,
          `/mail?${new URLSearchParams({ "thread-id": item.threadId })}`,
        )
      : null,
  };
}

async function chatSource(
  person: PersonContext,
  item: ItemRef,
): Promise<ResolvedOutputSource | null> {
  const connection = person.connections.get(item.connectionId);
  if (!connection) return null;
  const row = await prisma.chatReadMessage.findFirst({
    where: {
      connectionId: connection.sourceRowId,
      providerMessageId: item.itemId,
      connection: { emailAccount: { userId: person.userId } },
    },
    select: {
      conversation: { select: { id: true, name: true, webUrl: true } },
      connection: { select: { emailAccountId: true } },
    },
  });
  if (!row) return null;
  return {
    kind: "CHAT",
    emailAccountId: row.connection.emailAccountId,
    messageId: null,
    threadId: null,
    conversationId: row.conversation.id,
    fileId: null,
    title: row.conversation.name?.trim() || item.title || null,
    link: row.conversation.webUrl ?? null,
  };
}

async function fileSource(
  person: PersonContext,
  item: ItemRef,
): Promise<ResolvedOutputSource | null> {
  const connection = person.connections.get(item.connectionId);
  if (!connection) return null;
  const file = await prisma.storageFile.findFirst({
    where: {
      connectionKey: fileConnectionKey(
        connection.source as EngineSource,
        connection.sourceRowId,
      ),
      fileId: item.itemId,
      deletedAt: null,
      emailAccount: { userId: person.userId },
    },
    select: { id: true, name: true, webUrl: true, emailAccountId: true },
  });
  if (!file) return null;
  return {
    kind: "FILE",
    emailAccountId: file.emailAccountId,
    messageId: null,
    threadId: null,
    conversationId: null,
    fileId: file.id,
    title: file.name ?? null,
    link: file.webUrl ?? null,
  };
}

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
  const chats = items.filter(isChatItem);
  const files = items.filter(
    (i) => !isMailItem(i) && !isChatItem(i) && i.kind === "file",
  );
  const [chatRows, fileRows] = await Promise.all([
    chats.length ? chatSources(person, chats) : new Map(),
    files.length ? fileSources(person, files) : new Map(),
  ]);
  const sources: ResolvedOutputSource[] = [];
  for (const item of items) {
    const source = isMailItem(item)
      ? mailSource(person, item)
      : isChatItem(item)
        ? chatRows.get(item)
        : item.kind === "file"
          ? fileRows.get(item)
          : null;
    if (source) sources.push(source);
  }
  return sources;
}

const isChatItem = (item: ItemRef) =>
  item.source === "slack" || item.source === "teams";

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

// One query for all the chat messages of the items, one for all the files.
async function chatSources(person: PersonContext, items: ItemRef[]) {
  const wanted = items.flatMap((item) => {
    const connection = person.connections.get(item.connectionId);
    return connection ? [{ item, connection }] : [];
  });
  const found = new Map<ItemRef, ResolvedOutputSource>();
  if (!wanted.length) return found;
  const rows = await prisma.chatReadMessage.findMany({
    where: {
      connectionId: { in: wanted.map((w) => w.connection.sourceRowId) },
      providerMessageId: { in: wanted.map((w) => w.item.itemId) },
      connection: { emailAccount: { userId: person.userId } },
    },
    select: {
      connectionId: true,
      providerMessageId: true,
      conversation: { select: { id: true, name: true, webUrl: true } },
      connection: { select: { emailAccountId: true } },
    },
  });
  for (const { item, connection } of wanted) {
    const row = rows.find(
      (r) =>
        r.connectionId === connection.sourceRowId &&
        r.providerMessageId === item.itemId,
    );
    if (!row) continue;
    found.set(item, {
      kind: "CHAT",
      emailAccountId: row.connection.emailAccountId,
      messageId: null,
      threadId: null,
      conversationId: row.conversation.id,
      fileId: null,
      title: row.conversation.name?.trim() || item.title || null,
      link: row.conversation.webUrl ?? null,
    });
  }
  return found;
}

async function fileSources(person: PersonContext, items: ItemRef[]) {
  const wanted = items.flatMap((item) => {
    const connection = person.connections.get(item.connectionId);
    return connection
      ? [
          {
            item,
            key: fileConnectionKey(
              connection.source as EngineSource,
              connection.sourceRowId,
            ),
          },
        ]
      : [];
  });
  const found = new Map<ItemRef, ResolvedOutputSource>();
  if (!wanted.length) return found;
  const rows = await prisma.storageFile.findMany({
    where: {
      connectionKey: { in: wanted.map((w) => w.key) },
      fileId: { in: wanted.map((w) => w.item.itemId) },
      deletedAt: null,
      emailAccount: { userId: person.userId },
    },
    select: {
      id: true,
      name: true,
      webUrl: true,
      emailAccountId: true,
      connectionKey: true,
      fileId: true,
    },
  });
  for (const { item, key } of wanted) {
    const file = rows.find(
      (r) => r.connectionKey === key && r.fileId === item.itemId,
    );
    if (!file) continue;
    found.set(item, {
      kind: "FILE",
      emailAccountId: file.emailAccountId,
      messageId: null,
      threadId: null,
      conversationId: null,
      fileId: file.id,
      title: file.name ?? null,
      link: file.webUrl ?? null,
    });
  }
  return found;
}

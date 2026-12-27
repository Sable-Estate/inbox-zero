import { z } from "zod";
import { SystemType } from "@/generated/prisma/enums";
import { env } from "@/env";
import { readablePreview } from "@/utils/ai/content-sanitizer";
import { readableText } from "@/utils/ai/readable-text";
import { extractNameFromEmail } from "@/utils/email";
import { getConnectedEmailAccounts } from "@/utils/email/connected-accounts";
import type { EmailThread } from "@/utils/email/types";
import type { Logger } from "@/utils/logger";
import { parsedMessageMetadata } from "@/utils/mail-api/observations";
import { resolveMcpEmailAccount } from "@/utils/mcp/account-selection";
import { searchChatsForMcp } from "@/utils/mcp/chat-tools";
import { createDriveShare, shareExpiryOptions } from "@/utils/mcp/drive-shares";
import {
  listDriveFilesForMcp,
  listDriveSpacesForMcp,
} from "@/utils/mcp/drive-folders";
import { downloadDriveFile } from "@/utils/mcp/drive-read";
import { createMcpEmailProvider } from "@/utils/mcp/mailbox-budget";
import { searchStorageFilesForMcp } from "@/utils/mcp/storage-search";
import { isChatReadEnabled } from "@/utils/messaging/chat-read/config";
import { listProjectsFor } from "@/utils/projects/read";
import { getRuleLabel } from "@/utils/rule/consts";
import { loadMeetings } from "@/utils/today/meetings";
import { loadWaitingThreads } from "@/utils/today/waiting";
import type {
  ViewerFileEntry,
  ViewerFilesPage,
  ViewerInboxPage,
  ViewerInboxThread,
  ViewerListPage,
  ViewerTodayPage,
  ViewerTodayRow,
} from "@/utils/mcp/mail-client-contract";

export const PREVIEW_LIMIT_BYTES = 3 * 1024 * 1024;
/** Bytes per chunk: its base64 text stays well under 100,000 characters. */
export const FILE_CHUNK_BYTES = 70_000;
const INBOX_LIMIT = 40;

type Permissions = ViewerInboxPage["permissions"];
type Context = {
  userId: string;
  permissions: Permissions;
  logger: Logger;
};

export const viewerInboxInputShape = {
  query: z.string().trim().max(500).optional(),
  pageTokens: z.record(z.string(), z.string()).optional(),
  limit: z.number().int().min(1).max(INBOX_LIMIT).optional(),
};

export const viewerTodayInputShape = {
  limit: z.number().int().min(1).max(10).optional(),
};

export const viewerFilesInputShape = {
  emailAccountId: z.string().optional(),
  spaceId: z.string().max(128).optional(),
  spaceLabel: z.string().max(120).optional(),
  folderId: z.string().max(128).optional(),
  query: z.string().trim().max(200).optional(),
  limit: z.number().int().min(1).max(50).optional(),
};

export const viewerFileChunkInputShape = {
  emailAccountId: z.string().min(1),
  spaceId: z.string().max(128).optional(),
  itemId: z.string().min(1).max(128),
  offset: z.number().int().min(0).optional(),
};

export const viewerFileShareInputShape = {
  emailAccountId: z.string().min(1),
  spaceId: z.string().max(128).optional(),
  itemId: z.string().min(1).max(128),
};

export const viewerListInputShape = {
  query: z.string().trim().max(200).optional(),
  limit: z.number().int().min(1).max(50).optional(),
};

export function appUrl() {
  return env.NEXT_PUBLIC_BASE_URL.replace(/\/$/, "");
}

export async function loadViewerInbox(
  args: {
    query?: string;
    pageTokens?: Record<string, string>;
    limit?: number;
  },
  { userId, permissions, logger }: Context,
): Promise<ViewerInboxPage> {
  const accounts = await getConnectedEmailAccounts({ userId });
  const tokens = args.pageTokens ?? {};
  const listing = accounts.filter(
    (account) => !args.pageTokens || tokens[account.id],
  );
  const pages = await Promise.allSettled(
    listing.map(async (account) => {
      const provider = await createMcpEmailProvider({
        emailAccountId: account.id,
        provider: account.provider,
        logger,
      });
      const page = args.query?.trim()
        ? await provider.searchThreads({
            query: args.query,
            pageToken: tokens[account.id],
            maxResults: 25,
            messageFormat: "metadata",
          })
        : await provider.getThreadsWithQuery({
            query: { type: "inbox" },
            pageToken: tokens[account.id],
            maxResults: 25,
            messageFormat: "metadata",
          });
      return { account, page };
    }),
  );

  const threads: ViewerInboxThread[] = [];
  const pageTokens: Record<string, string> = {};
  const failedAccounts: string[] = [];
  pages.forEach((outcome, index) => {
    const account = listing[index];
    if (outcome.status === "rejected") {
      failedAccounts.push(account.email);
      return;
    }
    if (outcome.value.page.nextPageToken)
      pageTokens[account.id] = outcome.value.page.nextPageToken;
    for (const thread of outcome.value.page.threads)
      threads.push(summarizeThread(thread, account));
  });
  threads.sort((a, b) => b.date.localeCompare(a.date));

  return {
    permissions,
    appUrl: appUrl(),
    accounts: accounts.map(({ id, email, name, provider }) => ({
      id,
      email,
      name,
      provider,
    })),
    threads: threads.slice(0, args.limit ?? INBOX_LIMIT * 3),
    pageTokens: args.limit ? {} : pageTokens,
    failedAccounts,
  };
}

function summarizeThread(
  thread: EmailThread,
  account: { id: string; email: string },
): ViewerInboxThread {
  const messages = [...thread.messages].sort(
    (a, b) => Date.parse(a.date) - Date.parse(b.date),
  );
  const latest = messages.at(-1) ?? thread.messages[0];
  return {
    id: thread.id,
    emailAccountId: account.id,
    mailbox: account.email,
    subject: readableText(latest?.subject ?? ""),
    from: readableText(latest?.headers.from ?? ""),
    snippet: latest ? readablePreview(latest) : "",
    date: latest?.date ?? "",
    unread: messages.some((message) => !parsedMessageMetadata(message).read),
    messageCount: messages.length,
  };
}

export async function loadViewerToday(
  args: { limit?: number },
  { userId, permissions, logger }: Context,
): Promise<ViewerTodayPage> {
  const limit = args.limit ?? 5;
  const accounts = await getConnectedEmailAccounts({
    userId,
    includeInAllAccounts: true,
  });
  const now = new Date();
  const [answers, waiting, meetings] = await Promise.all([
    Promise.allSettled(
      accounts.map((account) => readAnswerRows(account, limit, logger)),
    ),
    loadWaitingThreads({
      accounts,
      mailboxCount: accounts.length,
      now,
      logger,
    }),
    loadMeetings({
      accounts,
      timeMin: now,
      timeMax: new Date(now.getTime() + 7 * 86_400_000),
      logger,
    }),
  ]);

  const failed = new Set<string>(waiting.failedAccountIds);
  const answer: ViewerTodayRow[] = [];
  let answerMore = false;
  answers.forEach((outcome, index) => {
    if (outcome.status === "rejected") failed.add(accounts[index].id);
    else {
      answer.push(...outcome.value.rows);
      answerMore ||= outcome.value.more;
    }
  });
  answer.sort((a, b) => (b.at ?? "").localeCompare(a.at ?? ""));

  return {
    permissions,
    appUrl: appUrl(),
    answer: answer.slice(0, limit),
    answerMore: answerMore || answer.length > limit,
    meetings: [...meetings.events]
      .sort((a, b) => a.start.localeCompare(b.start))
      .slice(0, limit)
      .map((meeting) => ({
        key: `meeting:${meeting.emailAccountId}:${meeting.id}`,
        kind: "meeting" as const,
        title: readableText(meeting.title),
        subject: "",
        preview: "",
        at: meeting.start,
        lateDays: null,
        emailAccountId: meeting.emailAccountId,
        threadId: null,
        link: meeting.joinUrl ?? meeting.url ?? null,
      })),
    waiting: waiting.rows.slice(0, limit).map((row) => ({
      key: `waiting:${row.emailAccountId}:${row.threadId}`,
      kind: "waiting" as const,
      title: readableText(row.name),
      subject: readableText(row.subject),
      preview: readableText(row.snippet),
      at: row.date,
      lateDays: row.lateDays,
      emailAccountId: row.emailAccountId,
      threadId: row.threadId,
      link: null,
    })),
    failedAccounts: accounts
      .filter((account) => failed.has(account.id))
      .map((account) => account.email),
  };
}

async function readAnswerRows(
  account: { id: string; provider: string },
  limit: number,
  logger: Logger,
) {
  const provider = await createMcpEmailProvider(
    { emailAccountId: account.id, provider: account.provider, logger },
    { maxBusyWaitMs: 0 },
  );
  const wanted = getRuleLabel(SystemType.TO_REPLY).trim().toLowerCase();
  const label = (await provider.getLabels()).find(
    (item) => item.name.trim().toLowerCase() === wanted,
  );
  if (!label) return { rows: [] as ViewerTodayRow[], more: false };
  const page = await provider.getThreadsWithQuery({
    query: { labelId: label.id },
    maxResults: limit,
    messageFormat: "metadata",
  });
  const rows = page.threads.map((thread): ViewerTodayRow => {
    const latest = [...thread.messages].sort(
      (a, b) => Date.parse(b.date) - Date.parse(a.date),
    )[0];
    const from = readableText(latest?.headers.from ?? "");
    return {
      key: `answer:${account.id}:${thread.id}`,
      kind: "answer",
      title: extractNameFromEmail(from) || from,
      subject: readableText(latest?.subject ?? ""),
      preview: latest ? readablePreview(latest) : "",
      at: latest?.date ?? null,
      lateDays: null,
      emailAccountId: account.id,
      threadId: thread.id,
      link: null,
    };
  });
  return { rows, more: Boolean(page.nextPageToken) };
}

export async function loadViewerFiles(
  args: z.infer<z.ZodObject<typeof viewerFilesInputShape>>,
  { userId, permissions, logger }: Context,
): Promise<ViewerFilesPage> {
  const base = { userId, emailAccountId: args.emailAccountId, logger };
  const page = (
    entries: ViewerFileEntry[],
    extra: Partial<ViewerFilesPage> = {},
  ): ViewerFilesPage => ({
    permissions,
    appUrl: appUrl(),
    entries,
    nextMarker: null,
    spaceId: args.spaceId ?? null,
    folderId: args.folderId ?? null,
    message: null,
    ...extra,
  });

  if (args.query) {
    const found = await searchStorageFilesForMcp({
      userId,
      emailAccountId: args.emailAccountId,
      logger,
      query: args.query,
      limit: args.limit ?? 30,
    });
    return page(linkedEntries(found.files, base.emailAccountId ?? ""));
  }

  if (args.spaceId || args.folderId) {
    const listing = await listDriveFilesForMcp({
      ...base,
      spaceId: args.spaceId,
      folderId: args.folderId,
      limit: args.limit ?? 50,
    });
    const accountId = listing.emailAccount?.id ?? args.emailAccountId ?? "";
    const label = args.spaceLabel ?? "Raven Drive";
    return page(
      listing.items.map((item) => ({
        id: item.id,
        name: readableText(item.name),
        kind: item.kind as "file" | "folder",
        source: args.spaceId ? ("team" as const) : ("raven" as const),
        sourceLabel: label,
        size: item.size ?? null,
        updatedAt: item.updatedAt ?? null,
        mimeType: null,
        emailAccountId: accountId,
        spaceId: args.spaceId ?? null,
        link: null,
        editUrl: editUrlFor(item.name, item.kind, accountId),
        canShare: item.kind === "file",
      })),
      {
        nextMarker: listing.nextMarker ?? null,
        message: "message" in listing ? (listing.message as string) : null,
      },
    );
  }

  const [own, spaces, linked] = await Promise.allSettled([
    listDriveFilesForMcp({ ...base, limit: args.limit ?? 30 }),
    listDriveSpacesForMcp(base),
    searchStorageFilesForMcp({
      userId,
      emailAccountId: args.emailAccountId,
      logger,
      limit: 20,
    }),
  ]);
  const entries: ViewerFileEntry[] = [];
  let message: string | null = null;
  let accountId = args.emailAccountId ?? "";
  if (spaces.status === "fulfilled") {
    accountId = spaces.value.emailAccount?.id ?? accountId;
    for (const space of spaces.value.spaces)
      if (space.kind === "team")
        entries.push({
          id: space.id,
          name: space.name,
          kind: "space",
          source: "team",
          sourceLabel: space.name,
          size: null,
          updatedAt: null,
          mimeType: null,
          emailAccountId: accountId,
          spaceId: space.id,
          link: null,
          editUrl: null,
          canShare: false,
        });
  }
  if (own.status === "fulfilled") {
    accountId = own.value.emailAccount?.id ?? accountId;
    message = "message" in own.value ? (own.value.message as string) : null;
    entries.unshift(
      ...own.value.items.map((item) => ({
        id: item.id,
        name: readableText(item.name),
        kind: item.kind as "file" | "folder",
        source: "raven" as const,
        sourceLabel: "Raven Drive",
        size: item.size ?? null,
        updatedAt: item.updatedAt ?? null,
        mimeType: null,
        emailAccountId: accountId,
        spaceId: null,
        link: null,
        editUrl: editUrlFor(item.name, item.kind, accountId),
        canShare: item.kind === "file",
      })),
    );
  }
  if (linked.status === "fulfilled")
    entries.push(
      ...linkedEntries(
        linked.value.files.filter((file) => !/raven/i.test(file.source)),
        accountId,
      ),
    );
  return page(entries, { message });
}

const EDITABLE = /\.(docx?|xlsx?|pptx?|odt|ods|odp|txt|md|csv)$/i;

/** The page of the Raven Drive screen, where a document is opened for editing. */
function editUrlFor(name: string, kind: string, accountId: string) {
  if (kind !== "file" || !EDITABLE.test(name) || !accountId) return null;
  return `${appUrl()}/${accountId}/storage/raven-drive`;
}

function linkedEntries(
  files: {
    name: string;
    source: string;
    folder?: string | null;
    modified: string | null;
    sizeBytes?: number | bigint | null;
    link?: string | null;
  }[],
  emailAccountId: string,
): ViewerFileEntry[] {
  return files.map((file, index) => ({
    id: `linked:${index}:${file.link ?? file.name}`,
    name: readableText(file.name),
    kind: "file",
    source: "linked",
    sourceLabel: file.source,
    size:
      file.sizeBytes === null || file.sizeBytes === undefined
        ? null
        : Number(file.sizeBytes),
    updatedAt: file.modified,
    mimeType: null,
    emailAccountId,
    spaceId: null,
    link: file.link ?? null,
    editUrl: null,
    canShare: false,
  }));
}

const recent = new Map<
  string,
  { at: number; content: Buffer; name: string; mimeType: string }
>();
const RECENT_MS = 60_000;

export async function loadViewerFileChunk(
  args: z.infer<z.ZodObject<typeof viewerFileChunkInputShape>>,
  { userId, logger }: Context,
) {
  const key = `${userId}:${args.emailAccountId}:${args.spaceId ?? ""}:${args.itemId}`;
  const now = Date.now();
  for (const [name, entry] of recent)
    if (now - entry.at > RECENT_MS) recent.delete(name);
  let entry = recent.get(key);
  if (!entry) {
    const file = await downloadDriveFile({
      userId,
      emailAccountId: args.emailAccountId,
      spaceId: args.spaceId,
      itemId: args.itemId,
      maxBytes: PREVIEW_LIMIT_BYTES,
    });
    entry = {
      at: now,
      content: file.content,
      name: file.file.name,
      mimeType: file.file.mimeType,
    };
    if (recent.size >= 3) recent.delete(recent.keys().next().value as string);
    recent.set(key, entry);
  }
  logger.info("Read a drive file chunk for the viewer");
  const offset = args.offset ?? 0;
  const slice = entry.content.subarray(offset, offset + FILE_CHUNK_BYTES);
  return {
    name: readableText(entry.name),
    mimeType: entry.mimeType,
    size: entry.content.length,
    offset,
    dataBase64: slice.toString("base64"),
    done: offset + slice.length >= entry.content.length,
  };
}

export async function shareViewerFile(
  args: z.infer<z.ZodObject<typeof viewerFileShareInputShape>>,
  { userId, logger }: Context,
) {
  const link = await createDriveShare({
    userId,
    emailAccountId: args.emailAccountId,
    spaceId: args.spaceId,
    itemId: args.itemId,
    expiresAt: shareExpiryOptions().defaultDate,
    logger,
  });
  return { url: link.url, expiresAt: link.expiresAt };
}

export async function loadViewerMessages(
  args: { query?: string; limit?: number },
  { userId, permissions, logger }: Context,
): Promise<ViewerListPage> {
  const empty = (message: string | null): ViewerListPage => ({
    permissions,
    appUrl: appUrl(),
    rows: [],
    message,
  });
  if (!isChatReadEnabled()) return empty(null);
  const found = (await searchChatsForMcp({
    userId,
    text: args.query,
    maxResults: args.limit ?? 30,
  })) as {
    emailAccountId: string;
    messages: {
      id: string;
      conversationId: string;
      conversationName: string | null;
      senderName: string | null;
      sentAt: string;
      text: string;
      permalink: string | null;
    }[];
  };
  logger.info("Listed chats for the viewer", { count: found.messages.length });
  return {
    ...empty(null),
    rows: found.messages.map((message) => ({
      id: message.id,
      title: message.conversationName || message.senderName || "",
      detail: message.text,
      at: message.sentAt,
      link:
        message.permalink ??
        `/mail/chats?${new URLSearchParams({ conversationId: message.conversationId })}`,
      emailAccountId: found.emailAccountId,
    })),
  };
}

export async function loadViewerProjects(
  args: { query?: string; limit?: number },
  { userId, permissions }: Context,
): Promise<ViewerListPage> {
  const account = await resolveMcpEmailAccount({ userId });
  const base = { permissions, appUrl: appUrl() };
  try {
    const projects = await listProjectsFor(userId);
    const wanted = args.query?.trim().toLowerCase();
    return {
      ...base,
      message: null,
      rows: projects
        .filter(
          (project) =>
            !project.archived &&
            (!wanted || project.name.toLowerCase().includes(wanted)),
        )
        .slice(0, args.limit ?? 50)
        .map((project) => ({
          id: project.id,
          title: readableText(project.name),
          detail: String(project.items),
          at: null,
          link: `/projects/${project.id}`,
          emailAccountId: account.id,
        })),
    };
  } catch {
    // Projects need the engine; without it the place is simply empty.
    return { ...base, rows: [], message: null };
  }
}

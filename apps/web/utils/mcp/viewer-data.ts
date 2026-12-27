import { z } from "zod";
import { SystemType } from "@/generated/prisma/enums";
import { env } from "@/env";
import { readablePreview } from "@/utils/ai/content-sanitizer";
import { readableText } from "@/utils/ai/readable-text";
import { extractNameFromEmail } from "@/utils/email";
import { getConnectedEmailAccounts } from "@/utils/email/connected-accounts";
import { getMessageTimestamp } from "@/utils/email/message-timestamp";
import type { EmailThread } from "@/utils/email/types";
import type { Logger } from "@/utils/logger";
import { parsedMessageMetadata } from "@/utils/mail-api/observations";
import { resolveMcpEmailAccount } from "@/utils/mcp/account-selection";
import { createDriveShare, shareExpiryOptions } from "@/utils/mcp/drive-shares";
import {
  listDriveFilesForMcp,
  listDriveSpacesForMcp,
} from "@/utils/mcp/drive-folders";
import {
  downloadDriveFile,
  getDriveFileMetadata,
} from "@/utils/mcp/drive-read";
import { createMcpEmailProvider } from "@/utils/mcp/mailbox-budget";
import {
  dedupeStorageFiles,
  searchStorageFiles,
  storageSearchSchema,
} from "@/utils/storage-ledger/search";
import { sourceWithSpace } from "@/utils/storage-ledger/space-label";
import { searchStorageFilesForMcp } from "@/utils/mcp/storage-search";
import { answerSize, MAX_ANSWER_CHARS } from "@/utils/mcp/viewer-size";
import { isChatReadEnabled } from "@/utils/messaging/chat-read/config";
import { chatAppUrl, openUrlFor } from "@/utils/messaging/chat-read/open-url";
import { chatMessageTokens } from "@/utils/messaging/chat-read/presentation";
import {
  type ChatReadSearchHit,
  connectionsForAccount,
  findRememberedSenderNames,
  listChatConversations,
  listChatMessages,
  markChatConversationRead,
  markChatConversationUnread,
  searchChatMessages,
  setChatConversationDone,
  type StoredConversation,
} from "@/utils/messaging/chat-read/store";
import { listProjectsFor } from "@/utils/projects/read";
import { getRuleLabel } from "@/utils/rule/consts";
import { loadMeetings } from "@/utils/today/meetings";
import { loadWaitingThreads } from "@/utils/today/waiting";
import type {
  ViewerChatRow,
  ViewerChatToken,
  ViewerConversationPage,
  ViewerConversationState,
  ViewerFileEntry,
  ViewerFilesPage,
  ViewerInboxPage,
  ViewerInboxThread,
  ViewerListPage,
  ViewerMessagesPage,
  ViewerTodayPage,
  ViewerTodayRow,
} from "@/utils/mcp/mail-client-contract";

export const PREVIEW_LIMIT_BYTES = 3 * 1024 * 1024;
/** Bytes per chunk: its base64 text stays well under 100,000 characters. */
export const FILE_CHUNK_BYTES = 65_000;
const INBOX_LIMIT = 40;
/** Threads of one answer for the full inbox, all mailboxes together. */
const INBOX_PAGE_THREADS = 100;

type Permissions = ViewerInboxPage["permissions"];
type Context = {
  userId: string;
  permissions: Permissions;
  logger: Logger;
};

export const viewerInboxInputShape = {
  query: z.string().trim().max(500).optional(),
  folder: z
    .enum([
      "inbox",
      "sent",
      "draft",
      "archive",
      "starred",
      "unread",
      "all",
      "spam",
      "trash",
    ])
    .optional(),
  labelId: z.string().max(256).optional(),
  emailAccountId: z.string().optional(),
  pageTokens: z.record(z.string(), z.string()).optional(),
  limit: z.number().int().min(1).max(INBOX_LIMIT).optional(),
};

export const viewerTodayInputShape = {
  limit: z.number().int().min(1).max(10).optional(),
};

export const viewerFilesInputShape = {
  emailAccountId: z.string().optional(),
  itemId: z.string().max(128).optional(),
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

/** One page of a conversation is this many messages, the same as the list's default. */
export const VIEWER_CHAT_PAGE = 30;
/** A search reads this many hits per mailbox, as search_chats does. */
const VIEWER_CHAT_SEARCH_HITS = 50;

export const viewerConversationInputShape = {
  emailAccountId: z.string().min(1),
  conversationId: z.string().min(1).max(128),
  before: z.string().max(64).optional(),
  beforeId: z.string().max(128).optional(),
};

export const viewerConversationActionInputShape = {
  emailAccountId: z.string().min(1),
  conversationId: z.string().min(1).max(128),
  action: z.enum(["read", "unread", "done", "restore"]),
};

export function appUrl() {
  return env.NEXT_PUBLIC_BASE_URL.replace(/\/$/, "");
}

export async function loadViewerInbox(
  args: {
    query?: string;
    folder?: string;
    labelId?: string;
    emailAccountId?: string;
    pageTokens?: Record<string, string>;
    limit?: number;
  },
  { userId, permissions, logger }: Context,
): Promise<ViewerInboxPage> {
  const accounts = await getConnectedEmailAccounts({ userId });
  const tokens = args.pageTokens ?? {};
  const listing = accounts.filter(
    (account) =>
      (!args.emailAccountId || account.id === args.emailAccountId) &&
      (!args.pageTokens || tokens[account.id]),
  );
  // Each mailbox gives the same share, so a page token always continues
  // exactly where that mailbox's page ended.
  const perMailbox =
    args.limit ??
    Math.min(25, Math.max(5, Math.floor(INBOX_PAGE_THREADS / listing.length)));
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
            maxResults: perMailbox,
            messageFormat: "metadata",
          })
        : await provider.getThreadsWithQuery({
            query: args.labelId
              ? { labelId: args.labelId }
              : { type: args.folder ?? "inbox" },
            pageToken: tokens[account.id],
            maxResults: perMailbox,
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
      // A mailbox that did not answer keeps its place for the next try.
      if (tokens[account.id]) pageTokens[account.id] = tokens[account.id];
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
    threads: args.limit ? threads.slice(0, args.limit) : threads,
    pageTokens: args.limit ? {} : pageTokens,
    failedAccounts,
  };
}

function summarizeThread(
  thread: EmailThread,
  account: { id: string; email: string },
): ViewerInboxThread {
  const messages = [...thread.messages].sort(
    (a, b) => getMessageTimestamp(a) - getMessageTimestamp(b),
  );
  const latest = messages.at(-1) ?? thread.messages[0];
  return {
    id: thread.id,
    emailAccountId: account.id,
    mailbox: account.email,
    subject: readableText(latest?.subject ?? ""),
    from: readableText(latest?.headers.from ?? ""),
    snippet: latest ? readablePreview(latest) : "",
    date: latest ? isoDate(latest) : "",
    unread: messages.some((message) => !parsedMessageMetadata(message).read),
    messageCount: messages.length,
  };
}

/** The date of a message as an ISO time, whatever form the provider gave it in. */
function isoDate(message: Parameters<typeof getMessageTimestamp>[0]) {
  const time = getMessageTimestamp(message);
  return time ? new Date(time).toISOString() : "";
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
      (a, b) => getMessageTimestamp(b) - getMessageTimestamp(a),
    )[0];
    const from = readableText(latest?.headers.from ?? "");
    return {
      key: `answer:${account.id}:${thread.id}`,
      kind: "answer",
      title: extractNameFromEmail(from) || from,
      subject: readableText(latest?.subject ?? ""),
      preview: latest ? readablePreview(latest) : "",
      at: latest ? isoDate(latest) : null,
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

  if (args.itemId) {
    const meta = await getDriveFileMetadata({
      userId,
      emailAccountId: args.emailAccountId,
      spaceId: args.spaceId,
      itemId: args.itemId,
    });
    const account = await resolveMcpEmailAccount({
      userId,
      emailAccountId: args.emailAccountId,
    });
    return page([
      driveEntry(meta, {
        accountId: account.id,
        spaceId: args.spaceId ?? null,
        label: args.spaceLabel ?? "Raven Drive",
      }),
    ]);
  }

  if (args.query) {
    const account = args.emailAccountId
      ? await resolveMcpEmailAccount({
          userId,
          emailAccountId: args.emailAccountId,
        })
      : undefined;
    const found = await searchStorageFiles({
      userId,
      emailAccountId: account?.id,
      filters: storageSearchSchema.parse({
        query: args.query,
        limit: args.limit ?? 30,
      }),
    });
    return page(
      dedupeStorageFiles(found.files).map((file) => {
        const ownDrive = file.source === "raven_drive";
        const spaceId = ownDrive ? (file.spaceId ?? null) : null;
        return {
          id: ownDrive ? file.fileId : `linked:${file.id}`,
          name: readableText(file.name),
          kind: "file" as const,
          source: ownDrive
            ? spaceId
              ? ("team" as const)
              : ("raven" as const)
            : ("linked" as const),
          sourceLabel: sourceWithSpace(file),
          size: file.sizeBytes,
          updatedAt: file.modifiedAt?.toISOString() ?? null,
          mimeType: file.mimeType,
          emailAccountId: file.emailAccountId,
          spaceId,
          link:
            ownDrive && file.openUrl ? `${appUrl()}${file.openUrl}` : file.link,
          editUrl: ownDrive
            ? editUrlFor(file.name, "file", {
                accountId: file.emailAccountId,
                spaceId,
                fileId: file.fileId,
              })
            : null,
          canShare: ownDrive,
        };
      }),
    );
  }

  if (args.spaceId || args.folderId) {
    const listing = await listDriveFilesForMcp({
      ...base,
      spaceId: args.spaceId,
      folderId: args.folderId,
      limit: args.limit ?? 50,
    });
    const accountId = listing.emailAccount?.id ?? args.emailAccountId ?? "";
    return page(
      listing.items.map((item) =>
        driveEntry(item, {
          accountId,
          spaceId: args.spaceId ?? null,
          folderId: args.folderId ?? null,
          label: args.spaceLabel ?? "Raven Drive",
        }),
      ),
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
          link: ravenDriveUrl({ accountId, spaceId: space.id }),
          editUrl: null,
          canShare: false,
        });
  }
  if (own.status === "fulfilled") {
    accountId = own.value.emailAccount?.id ?? accountId;
    message = "message" in own.value ? (own.value.message as string) : null;
    entries.unshift(
      ...own.value.items.map((item) =>
        driveEntry(item, { accountId, spaceId: null, label: "Raven Drive" }),
      ),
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

type DriveItemFields = {
  id: string;
  name: string;
  kind: string;
  size?: number | null;
  updatedAt?: string | null;
};

function driveEntry(
  item: DriveItemFields,
  where: {
    accountId: string;
    spaceId: string | null;
    folderId?: string | null;
    label: string;
  },
): ViewerFileEntry {
  const isFile = item.kind === "file";
  const at = {
    accountId: where.accountId,
    spaceId: where.spaceId,
    folderId: where.folderId,
    fileId: item.id,
  };
  return {
    id: item.id,
    name: readableText(item.name),
    kind: item.kind as "file" | "folder",
    source: where.spaceId ? "team" : "raven",
    sourceLabel: where.label,
    size: item.size ?? null,
    updatedAt: item.updatedAt ?? null,
    mimeType: null,
    emailAccountId: where.accountId,
    spaceId: where.spaceId,
    link: isFile ? ravenDriveUrl(at) : null,
    editUrl: editUrlFor(item.name, item.kind, at),
    canShare: isFile,
  };
}

const EDITABLE = /\.(docx?|xlsx?|pptx?|odt|ods|odp|txt|md|csv)$/i;

/** The Raven Drive screen, with the space, folder and file it should show. */
function ravenDriveUrl({
  accountId,
  spaceId,
  folderId,
  fileId,
}: {
  accountId: string;
  spaceId?: string | null;
  folderId?: string | null;
  fileId?: string;
}) {
  if (!accountId) return null;
  const query = new URLSearchParams();
  if (spaceId) query.set("space", spaceId);
  if (folderId) query.set("folder", folderId);
  if (fileId) query.set("file", fileId);
  const text = query.toString();
  return `${appUrl()}/${accountId}/storage/raven-drive${text ? `?${text}` : ""}`;
}

/** Documents are opened for editing from the Raven Drive screen, on their own page. */
function editUrlFor(
  name: string,
  kind: string,
  at: Parameters<typeof ravenDriveUrl>[0],
) {
  return kind === "file" && EDITABLE.test(name) ? ravenDriveUrl(at) : null;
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
): Promise<ViewerMessagesPage> {
  const base: ViewerMessagesPage = {
    permissions,
    appUrl: appUrl(),
    rows: [],
    message: null,
    status: "ok",
    failedAccounts: [],
    cutByLimit: false,
    moreMatches: false,
    cut: false,
  };
  if (!isChatReadEnabled()) return { ...base, status: "chatsOff" };
  const limit = Math.min(args.limit ?? 30, 50);
  const query = args.query?.trim();
  const accounts = await getConnectedEmailAccounts({ userId });
  const answers = await Promise.allSettled(
    accounts.map((account) => readChatRows(account, query)),
  );
  const rows: ViewerChatRow[] = [];
  const failedAccounts: string[] = [];
  let linked = 0;
  let answered = 0;
  let moreMatches = false;
  answers.forEach((outcome, index) => {
    if (outcome.status === "rejected") {
      failedAccounts.push(accounts[index].email);
      return;
    }
    answered += 1;
    linked += outcome.value.linked;
    moreMatches ||= outcome.value.moreMatches;
    rows.push(...outcome.value.rows);
  });
  if (accounts.length > 0 && answered === 0)
    throw new Error("No mailbox could be read for chats.");
  rows.sort((a, b) => (b.at ?? "").localeCompare(a.at ?? ""));
  const page: ViewerMessagesPage = {
    ...base,
    status:
      linked === 0 && answered === accounts.length ? "noChatLinked" : "ok",
    failedAccounts,
    moreMatches,
    cutByLimit: rows.length > limit,
    rows: rows.slice(0, limit),
  };
  page.cut = cutListDetails(page);
  logger.info("Listed chats for the viewer", { count: page.rows.length });
  return page;
}

/** One mailbox's share of the Messages list: a search of hits, or the open conversations. */
async function readChatRows(
  account: { id: string; email: string },
  query: string | undefined,
): Promise<{ rows: ViewerChatRow[]; linked: number; moreMatches: boolean }> {
  const connections = await connectionsForAccount(account.id);
  if (connections.length === 0)
    return { rows: [], linked: 0, moreMatches: false };
  if (query) {
    const hits = await searchChatMessages({
      emailAccountId: account.id,
      text: query,
      limit: VIEWER_CHAT_SEARCH_HITS,
    });
    // includeDone returns only done ones, so the unread mark needs both calls.
    const [open, done] = await Promise.all([
      listChatConversations({ emailAccountId: account.id }),
      listChatConversations({ emailAccountId: account.id, includeDone: true }),
    ]);
    const unreadOf = new Map(
      [...open, ...done].map((conversation) => [
        conversation.id,
        conversation.unreadCount > 0,
      ]),
    );
    const newest = new Map<string, ChatReadSearchHit>();
    for (const hit of hits)
      if (!newest.has(hit.conversationId)) newest.set(hit.conversationId, hit);
    const names = await senderNamesFor(
      [...newest.values()].map((hit) => ({
        connectionId: hit.connectionId,
        text: hit.text,
      })),
    );
    return {
      linked: connections.length,
      moreMatches: hits.length >= VIEWER_CHAT_SEARCH_HITS,
      rows: [...newest.values()].map((hit) => ({
        id: hit.conversationId,
        title: readableText(hit.conversationName || hit.senderName || ""),
        detail: tokensText(hit.text, names.get(hit.connectionId)),
        at: hit.sentAt.toISOString(),
        link: chatLink(hit.conversationId),
        emailAccountId: account.id,
        unread: unreadOf.get(hit.conversationId) ?? false,
      })),
    };
  }
  const conversations = await listChatConversations({
    emailAccountId: account.id,
  });
  const names = await senderNamesFor(
    conversations.flatMap((conversation) =>
      conversation.lastMessage
        ? [
            {
              connectionId: conversation.connectionId,
              text: conversation.lastMessage.text,
            },
          ]
        : [],
    ),
  );
  return {
    linked: connections.length,
    moreMatches: false,
    rows: conversations.map((conversation) =>
      conversationRow(conversation, account.id, names),
    ),
  };
}

export async function loadViewerConversation(
  args: z.infer<z.ZodObject<typeof viewerConversationInputShape>>,
  { userId, permissions, logger }: Context,
): Promise<ViewerConversationPage> {
  const base: ViewerConversationPage = {
    permissions,
    appUrl: appUrl(),
    emailAccountId: args.emailAccountId,
    conversationId: args.conversationId,
    status: "ok",
    name: "",
    provider: "",
    isDone: false,
    unread: false,
    syncError: null,
    answerUrl: null,
    messages: [],
    older: null,
    hasOlder: false,
    cut: false,
  };
  if (!isChatReadEnabled()) return { ...base, status: "chatsOff" };
  const before = parseChatCursor(args.before, args.beforeId);
  const account = await chatAccount(userId, args.emailAccountId);
  if (!account) return { ...base, status: "notAvailable" };
  const { conversation, messages, hasMore, nextBefore } =
    await listChatMessages({
      emailAccountId: account.id,
      conversationId: args.conversationId,
      limit: VIEWER_CHAT_PAGE,
      before,
    });
  if (!conversation) return { ...base, status: "notAvailable" };
  const names = await senderNamesFor(
    messages.map((message) => ({
      connectionId: conversation.connectionId,
      text: message.text,
    })),
  );
  const senderNames = names.get(conversation.connectionId) ?? new Map();
  const page: ViewerConversationPage = {
    ...base,
    name: readableText(conversation.name || conversation.workspaceName || ""),
    provider: conversation.provider,
    isDone: Boolean(conversation.doneAt),
    unread: conversation.unreadCount > 0,
    syncError: conversation.syncError
      ? readableText(conversation.syncError)
      : null,
    answerUrl: chatAppUrl(openUrlFor(conversation)),
    messages: messages.map((message) => ({
      id: message.id,
      sender: readableText(message.senderName || ""),
      at: message.sentAt.toISOString(),
      parts: chatMessageTokens(
        readableText(message.text),
        senderNames,
      ) as ViewerChatToken[],
      isOwn:
        conversation.providerUserId !== null &&
        message.senderId === conversation.providerUserId,
    })),
    older: nextBefore
      ? { sentAt: nextBefore.sentAt.toISOString(), id: nextBefore.id }
      : null,
    hasOlder: hasMore,
  };
  page.cut = cutMessageParts(page);
  logger.info("Read a chat conversation for the viewer", {
    count: page.messages.length,
  });
  return page;
}

export async function changeViewerConversation(
  args: z.infer<z.ZodObject<typeof viewerConversationActionInputShape>>,
  { userId, logger }: Context,
): Promise<ViewerConversationState> {
  const base: ViewerConversationState = {
    conversationId: args.conversationId,
    status: "ok",
    unread: false,
    isDone: false,
  };
  if (!isChatReadEnabled()) return { ...base, status: "chatsOff" };
  const account = await chatAccount(userId, args.emailAccountId);
  if (!account) return { ...base, status: "notAvailable" };
  const input = {
    emailAccountId: account.id,
    conversationId: args.conversationId,
  };
  // The store's changes give no sign when the conversation is unknown, so look it up first.
  const found = await listChatMessages({ ...input, limit: 1 });
  if (!found.conversation) return { ...base, status: "notAvailable" };
  if (args.action === "read") await markChatConversationRead(input);
  else if (args.action === "unread") await markChatConversationUnread(input);
  else
    await setChatConversationDone({ ...input, done: args.action === "done" });
  const after = await listChatMessages({ ...input, limit: 1 });
  logger.info("Changed a chat conversation for the viewer", {
    action: args.action,
  });
  return {
    ...base,
    unread: (after.conversation?.unreadCount ?? 0) > 0,
    isDone: Boolean(after.conversation?.doneAt),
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

function conversationRow(
  conversation: StoredConversation,
  accountId: string,
  names: Map<string, Map<string, string>>,
): ViewerChatRow {
  const last = conversation.lastMessage;
  return {
    id: conversation.id,
    title: readableText(
      conversation.name || last?.senderName || conversation.workspaceName || "",
    ),
    detail: last
      ? tokensText(last.text, names.get(conversation.connectionId))
      : "",
    at: (last?.sentAt ?? conversation.lastMessageAt)?.toISOString() ?? null,
    link: chatLink(conversation.id),
    emailAccountId: accountId,
    unread: conversation.unreadCount > 0,
  };
}

function chatLink(conversationId: string) {
  return `/mail/chats?${new URLSearchParams({ conversationId })}`;
}

/** A list line is the parts' text joined; names and titles are cleaned too. */
function tokensText(text: string, names: Map<string, string> | undefined) {
  return chatMessageTokens(readableText(text), names ?? new Map())
    .map((token) => token.text)
    .join("");
}

/** The stored name for each `<@U1>` mention, looked up once per connection. */
async function senderNamesFor(
  messages: { connectionId: string; text: string }[],
): Promise<Map<string, Map<string, string>>> {
  const byConnection = new Map<string, Set<string>>();
  for (const message of messages) {
    const ids = byConnection.get(message.connectionId) ?? new Set<string>();
    for (const match of readableText(message.text).matchAll(/<@([A-Z0-9]+)>/g))
      ids.add(match[1]);
    byConnection.set(message.connectionId, ids);
  }
  const out = new Map<string, Map<string, string>>();
  for (const [connectionId, ids] of byConnection) {
    const names = await findRememberedSenderNames({
      connectionId,
      senderIds: [...ids],
    });
    out.set(connectionId, new Map(Object.entries(names)));
  }
  return out;
}

/** A mailbox that is not the person's answers like an unknown one. */
async function chatAccount(userId: string, emailAccountId: string) {
  try {
    return await resolveMcpEmailAccount({ userId, emailAccountId });
  } catch {
    return null;
  }
}

/** Both halves of a cursor or none; half a cursor is refused, never silently dropped. */
function parseChatCursor(
  before: string | undefined,
  beforeId: string | undefined,
): { sentAt: Date; id: string } | undefined {
  if (!before && !beforeId) return;
  if (!before || !beforeId)
    throw new Error("A cursor needs both before and beforeId.");
  const sentAt = new Date(before);
  if (Number.isNaN(sentAt.getTime()))
    throw new Error("The cursor's before is not a valid time.");
  return { sentAt, id: beforeId };
}

/** Room left for texts once the answer's fixed fields are counted, halved because the readable text counts them again. */
const CHAT_SIZE_MARGIN = 4000;

function textBudget(fixed: number) {
  return Math.max(
    0,
    Math.floor((MAX_ANSWER_CHARS - CHAT_SIZE_MARGIN - fixed) / 2),
  );
}

/** Shares a budget among items longest-first: each gets at most an equal share of what is left. */
function budgetsFor(sizes: number[], total: number): number[] {
  const order = sizes
    .map((size, index) => ({ size, index }))
    .sort((a, b) => a.size - b.size);
  const out = new Array<number>(sizes.length).fill(0);
  let remaining = total;
  order.forEach(({ size, index }, position) => {
    const share = Math.floor(remaining / (sizes.length - position));
    out[index] = Math.min(size, share);
    remaining -= out[index];
  });
  return out;
}

/** Shortens the list lines, longest first, so the whole answer fits what the tool counts. */
function cutListDetails(page: ViewerMessagesPage): boolean {
  const rows = page.rows;
  if (!rows.length) return false;
  const fixed = answerSize({
    ...page,
    rows: rows.map((row) => ({ ...row, detail: "" })),
  });
  const budgets = budgetsFor(
    rows.map((row) => row.detail.length),
    textBudget(fixed),
  );
  let cut = false;
  rows.forEach((row, index) => {
    if (budgets[index] < row.detail.length) {
      row.detail = row.detail.slice(0, budgets[index]);
      cut = true;
    }
  });
  for (
    let round = 0;
    round < 200 && answerSize(page) > MAX_ANSWER_CHARS - CHAT_SIZE_MARGIN / 2;
    round += 1
  ) {
    const longest = rows.reduce((best, row) =>
      row.detail.length > best.detail.length ? row : best,
    );
    if (longest.detail.length < 2) break;
    longest.detail = longest.detail.slice(
      0,
      Math.floor(longest.detail.length * 0.6),
    );
    cut = true;
  }
  return cut;
}

/** Shortens the messages' parts, longest first; a link that does not fit is left out whole. */
function cutMessageParts(page: ViewerConversationPage): boolean {
  const messages = page.messages;
  if (!messages.length) return false;
  const fixed = answerSize({
    ...page,
    messages: messages.map((message) => ({ ...message, parts: [] })),
  });
  const sizes = messages.map((message) => JSON.stringify(message.parts).length);
  const budgets = budgetsFor(sizes, textBudget(fixed));
  let cut = false;
  messages.forEach((message, index) => {
    if (budgets[index] < sizes[index]) {
      message.parts = fitParts(message.parts, budgets[index]);
      cut = true;
    }
  });
  for (
    let round = 0;
    round < 200 && answerSize(page) > MAX_ANSWER_CHARS - CHAT_SIZE_MARGIN / 2;
    round += 1
  ) {
    const longest = messages.reduce((best, message) =>
      JSON.stringify(message.parts).length > JSON.stringify(best.parts).length
        ? message
        : best,
    );
    const size = JSON.stringify(longest.parts).length;
    if (size <= 2) break;
    longest.parts = fitParts(longest.parts, Math.floor(size * 0.6));
    cut = true;
  }
  return cut;
}

/** Keeps the parts that fit a budget of their joined JSON; a link's address is never cut. */
function fitParts(parts: ViewerChatToken[], budget: number): ViewerChatToken[] {
  const out: ViewerChatToken[] = [];
  let used = 2;
  for (const part of parts) {
    const cost = JSON.stringify(part).length + (out.length ? 1 : 0);
    if (used + cost <= budget) {
      out.push(part);
      used += cost;
      continue;
    }
    if (part.type === "link") continue;
    const overhead =
      JSON.stringify({ ...part, text: "" }).length + (out.length ? 1 : 0);
    const room = budget - used - overhead;
    if (room >= 1) out.push({ ...part, text: part.text.slice(0, room) });
    break;
  }
  return out;
}

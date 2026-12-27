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
import { searchChatsForMcp } from "@/utils/mcp/chat-tools";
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
): Promise<ViewerListPage> {
  const empty = (message: string | null): ViewerListPage => ({
    permissions,
    appUrl: appUrl(),
    rows: [],
    message,
  });
  if (!isChatReadEnabled()) return empty(null);
  const limit = args.limit ?? 30;
  const accounts = await getConnectedEmailAccounts({ userId });
  const answers = await Promise.allSettled(
    accounts.map(
      (account) =>
        searchChatsForMcp({
          userId,
          emailAccountId: account.id,
          text: args.query,
          maxResults: limit,
        }) as Promise<{
          emailAccountId: string;
          messages: {
            id: string;
            conversationId: string;
            conversationName: string | null;
            senderName: string | null;
            sentAt: string;
            text: string;
          }[];
        }>,
    ),
  );
  const rows = answers.flatMap((answer) =>
    answer.status === "fulfilled"
      ? answer.value.messages.map((message) => ({
          id: message.id,
          title: readableText(
            message.conversationName || message.senderName || "",
          ),
          detail: readableText(message.text),
          at: message.sentAt,
          // The page of Raven Elite for the conversation; a chat app's own address is not used.
          link: `/mail/chats?${new URLSearchParams({ conversationId: message.conversationId })}`,
          emailAccountId: answer.value.emailAccountId,
        }))
      : [],
  );
  rows.sort((a, b) => b.at.localeCompare(a.at));
  logger.info("Listed chats for the viewer", { count: rows.length });
  return { ...empty(null), rows: rows.slice(0, limit) };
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

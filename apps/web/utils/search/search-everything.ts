import type { ChatReadProvider } from "@/generated/prisma/enums";
import { splitRecipientList } from "@/utils/email";
import { getMessageTimestamp } from "@/utils/email/message-timestamp";
import { createEmailProvider } from "@/utils/email/provider";
import { classifyEmailAccountProviderIssue } from "@/utils/email/provider-health";
import { getProviderRateLimitRetryAfterSeconds } from "@/utils/email/rate-limit";
import {
  isProviderRateLimitModeError,
  toRateLimitProvider,
} from "@/utils/email/rate-limit-mode-error";
import type { ProviderMailboxSearch } from "@/utils/email/types";
import {
  getErrorMessage,
  isGmailQuotaExceededError,
  isGmailRateLimitExceededError,
  isInvalidGrantError,
  isOutlookAccessDeniedError,
  isOutlookThrottlingError,
} from "@/utils/error";
import {
  extractErrorInfo as extractGmailErrorInfo,
  isRetryableError as isGmailRetryableError,
} from "@/utils/gmail/retry";
import type { Logger } from "@/utils/logger";
import { parsedMessageMetadata } from "@/utils/mail-api/observations";
import {
  listMcpEmailAccounts,
  resolveMcpEmailAccount,
} from "@/utils/mcp/account-selection";
import { isChatReadEnabled } from "@/utils/messaging/chat-read/config";
import {
  type ChatReadSearchHit,
  searchChatMessages,
} from "@/utils/messaging/chat-read/store";
import {
  extractErrorInfo as extractOutlookErrorInfo,
  isRetryableError as isOutlookRetryableError,
} from "@/utils/outlook/retry";
import prisma from "@/utils/prisma";
import { searchStorageFiles } from "@/utils/storage-ledger/search";
import type { ParsedMessage } from "@/utils/types";

const DEFAULT_SEARCH_LIMIT = 10;
const SOURCE_TIMEOUT_MS = 8000;
const DEFAULT_BUSY_RETRY_SECONDS = 30;
const MAX_SNIPPET_LENGTH = 200;
const ALL_SOURCES: readonly SearchSourceKind[] = ["mail", "chats", "files"];
const EXCLUDED_MAIL_ROLES = new Set(["draft", "spam", "trash"]);
const EXCLUDED_MAIL_LABELS = new Set(["DRAFT", "SPAM", "TRASH"]);

export type SearchSourceKind = "mail" | "chats" | "files";

export type SearchSourceState =
  | "ok"
  | "slow"
  | "link_expired"
  | "switched_off"
  | "busy"
  | "error";

export type SearchSourceStatus = {
  id: string;
  kind: SearchSourceKind;
  label: string;
  emailAccountId?: string;
  provider?: string;
  state: SearchSourceState;
  count: number;
  hasMore: boolean;
  retryAt?: string;
  retryAfterSeconds?: number;
};

export type SearchEmailLocation = {
  emailAccountId: string;
  account: string;
  messageId: string;
  threadId: string;
  externalUrl?: string;
};

export type SearchItemOpen =
  | {
      kind: "email";
      emailAccountId: string;
      messageId: string;
      threadId: string;
      externalUrl?: string;
      locations: SearchEmailLocation[];
    }
  | {
      kind: "chat";
      emailAccountId: string;
      provider: ChatReadProvider;
      conversationId: string;
      messageId: string;
      threadId?: string | null;
      permalink?: string | null;
    }
  | {
      kind: "file";
      emailAccountId: string;
      fileId: string;
      source: string;
      url: string | null;
      folder: string | null;
      sourceMessageId?: string | null;
    };

export type SearchItem = {
  kind: "email" | "chat" | "file";
  id: string;
  account: string;
  accounts: string[];
  title: string;
  people: string[];
  date: string | null;
  snippet: string;
  threadId: string | null;
  open: SearchItemOpen;
};

export type SearchItemMerge = {
  id: string;
  accounts: string[];
  open: SearchItemOpen;
};

export type SearchSourceEvent = {
  type: "source";
  source: SearchSourceStatus;
  items: SearchItem[];
  merged: SearchItemMerge[];
  totals: {
    itemsSoFar: number;
    sourcesDone: number;
    sourcesTotal: number;
  };
};

export type SearchTotals = {
  totalItems: number;
  sourcesTotal: number;
  sourcesDone: number;
  sourcesOk: number;
  hasMore: boolean;
};

export type SearchEverythingResult = {
  items: SearchItem[];
  sources: SearchSourceStatus[];
  totals: SearchTotals;
};

export type SearchEverythingInput = {
  userId: string;
  text?: string;
  person?: string;
  from?: Date | string;
  to?: Date | string;
  sources?: SearchSourceKind[];
  limit?: number;
  emailAccountIds?: string[];
  logger: Logger;
  onSourceResult?: (event: SearchSourceEvent) => void;
};

type LinkedAccount = Awaited<ReturnType<typeof listMcpEmailAccounts>>[number];

type IndexedSearchEntry = {
  dedupeKey: string;
  item: SearchItem;
  timestampMs: number;
  sourceOrder: number;
  itemOrder: number;
};

type SourceExecutionResult = {
  status: SearchSourceStatus;
  entries: Array<{
    dedupeKey: string;
    item: SearchItem;
    timestampMs: number;
  }>;
};

type SourceTask = {
  order: number;
  run: () => Promise<SourceExecutionResult>;
};

export async function searchEverything(
  input: SearchEverythingInput,
): Promise<SearchEverythingResult> {
  const textPredicate = buildTextPredicate(input.text);
  const person = input.person?.trim() || undefined;
  const from = parseSearchDate(input.from, "from");
  const to = parseSearchDate(input.to, "to");
  const requestedSources = normalizeSources(input.sources);

  if (
    (!textPredicate && !person && !from && !to) ||
    requestedSources.length === 0
  ) {
    return emptyResult();
  }

  const limit = Math.max(1, Math.trunc(input.limit ?? DEFAULT_SEARCH_LIMIT));
  const userAccounts = await listMcpEmailAccounts(input.userId);
  const requestedAccountIds = normalizeAccountIds(input.emailAccountIds);
  const accounts = requestedAccountIds
    ? userAccounts.filter((account) => requestedAccountIds.has(account.id))
    : userAccounts;

  if (requestedAccountIds && accounts.length === 0) {
    return emptyResult();
  }

  const tasks: SourceTask[] = [];
  let nextOrder = 0;

  if (requestedSources.includes("mail")) {
    if (accounts.length === 0) {
      tasks.push({
        order: nextOrder++,
        run: async () => ({
          status: {
            id: "mail",
            kind: "mail",
            label: "Mail",
            state: "switched_off",
            count: 0,
            hasMore: false,
          },
          entries: [],
        }),
      });
    } else {
      const mailboxSearch: ProviderMailboxSearch = {
        mailbox: "all",
        ...(textPredicate ? { text: textPredicate } : {}),
        ...(person ? { person } : {}),
        ...(from ? { after: from } : {}),
        ...(to ? { before: to } : {}),
        excludedRoles: ["draft", "spam", "trash"],
      };
      for (const account of accounts) {
        tasks.push({
          order: nextOrder++,
          run: () =>
            searchMailbox({
              userId: input.userId,
              account,
              mailboxSearch,
              limit,
              logger: input.logger,
            }),
        });
      }
    }
  }

  if (requestedSources.includes("chats")) {
    const chatTasks = await buildChatTasks({
      accounts,
      text: textPredicate?.value,
      person,
      from,
      to,
      limit,
      logger: input.logger,
    });
    for (const run of chatTasks) {
      tasks.push({ order: nextOrder++, run });
    }
  }

  if (requestedSources.includes("files")) {
    const allowedAccountIds = requestedAccountIds
      ? new Set(accounts.map((account) => account.id))
      : undefined;
    tasks.push({
      order: nextOrder++,
      run: () =>
        searchFilesSource({
          userId: input.userId,
          emailAccountId:
            requestedAccountIds && accounts.length === 1
              ? accounts[0]?.id
              : undefined,
          allowedAccountIds,
          text: textPredicate?.value,
          person,
          from,
          to,
          limit,
          logger: input.logger,
        }),
    });
  }

  const sourcesTotal = tasks.length;
  const completedResults = new Array<SourceExecutionResult>(sourcesTotal);
  const streamedByKey = new Map<string, SearchItem>();
  let sourcesDone = 0;

  await Promise.all(
    tasks.map(async (task) => {
      const result = await task.run();
      completedResults[task.order] = result;
      sourcesDone += 1;

      if (input.onSourceResult) {
        const { added, merged } = recordStreamedEntries(
          streamedByKey,
          result.entries,
        );
        input.onSourceResult({
          type: "source",
          source: result.status,
          items: added,
          merged,
          totals: {
            itemsSoFar: streamedByKey.size,
            sourcesDone,
            sourcesTotal,
          },
        });
      }
    }),
  );

  const items = mergeCompletedEntries(completedResults);
  const sources = completedResults.map((result) => result.status);

  return {
    items,
    sources,
    totals: {
      totalItems: items.length,
      sourcesTotal,
      sourcesDone,
      sourcesOk: sources.filter((source) => source.state === "ok").length,
      hasMore: sources.some((source) => source.hasMore),
    },
  };
}

async function searchMailbox({
  userId,
  account,
  mailboxSearch,
  limit,
  logger,
}: {
  userId: string;
  account: LinkedAccount;
  mailboxSearch: ProviderMailboxSearch;
  limit: number;
  logger: Logger;
}): Promise<SourceExecutionResult> {
  const baseStatus = {
    id: `mail:${account.id}`,
    kind: "mail" as const,
    label: account.email,
    emailAccountId: account.id,
    provider: account.provider,
  };

  return withSourceTimeout(
    baseStatus,
    async () => {
      try {
        const resolved = await resolveMcpEmailAccount({
          userId,
          emailAccountId: account.id,
        });
        const emailProvider = await createEmailProvider({
          emailAccountId: resolved.id,
          provider: resolved.provider,
          logger,
        });
        const searchResult = await emailProvider.searchMessages({
          query: "",
          mailboxSearch,
          maxResults: limit,
          retryRateLimits: false,
        });

        const visibleMessages = searchResult.messages.filter(
          (message) => !isExcludedMailMessage(message),
        );
        const entries = sortEntriesNewestFirst(
          visibleMessages.map((message) => toEmailEntry(resolved, message)),
        );

        return {
          status: {
            ...baseStatus,
            state: "ok",
            count: entries.length,
            hasMore: Boolean(searchResult.nextPageToken),
          },
          entries,
        };
      } catch (error) {
        const failure = classifySourceError(error, account.provider);
        logger.warn("Search mailbox failed", {
          emailAccountId: account.id,
          provider: account.provider,
          state: failure.state,
          errorName: error instanceof Error ? error.name : "UnknownError",
        });
        return {
          status: {
            ...baseStatus,
            ...failure,
            count: 0,
            hasMore: false,
          },
          entries: [],
        };
      }
    },
    logger,
  );
}

type ChatConnectionRow = {
  id: string;
  emailAccountId: string;
  provider: ChatReadProvider;
  isConnected: boolean;
  workspaceName: string | null;
};

async function buildChatTasks({
  accounts,
  text,
  person,
  from,
  to,
  limit,
  logger,
}: {
  accounts: LinkedAccount[];
  text?: string;
  person?: string;
  from?: Date;
  to?: Date;
  limit: number;
  logger: Logger;
}): Promise<Array<() => Promise<SourceExecutionResult>>> {
  if (!isChatReadEnabled() || accounts.length === 0) {
    return [
      async () => ({
        status: {
          id: "chats",
          kind: "chats",
          label: "Chats",
          state: "switched_off",
          count: 0,
          hasMore: false,
        },
        entries: [],
      }),
    ];
  }

  let connections: ChatConnectionRow[];
  try {
    const accountOrder = new Map(
      accounts.map((account, index) => [account.id, index]),
    );
    const rows =
      (await prisma.chatReadConnection.findMany({
        where: {
          emailAccountId: { in: accounts.map((account) => account.id) },
        },
        select: {
          id: true,
          emailAccountId: true,
          provider: true,
          isConnected: true,
          workspaceName: true,
        },
      })) ?? [];
    connections = [...rows].sort((a, b) => {
      const orderDiff =
        (accountOrder.get(a.emailAccountId) ?? 0) -
        (accountOrder.get(b.emailAccountId) ?? 0);
      if (orderDiff !== 0) return orderDiff;
      return a.provider.localeCompare(b.provider);
    });
  } catch (error) {
    logger.warn("Failed to list chat connections for search", {
      errorName: error instanceof Error ? error.name : "UnknownError",
    });
    return [
      async () => ({
        status: {
          id: "chats",
          kind: "chats",
          label: "Chats",
          state: "error",
          count: 0,
          hasMore: false,
        },
        entries: [],
      }),
    ];
  }

  if (connections.length === 0) {
    return [
      async () => ({
        status: {
          id: "chats",
          kind: "chats",
          label: "Chats",
          state: "switched_off",
          count: 0,
          hasMore: false,
        },
        entries: [],
      }),
    ];
  }

  return connections.map((connection) => {
    const label = formatChatSourceLabel(
      connection.provider,
      connection.workspaceName,
    );
    const baseStatus = {
      id: `chats:${connection.emailAccountId}:${connection.provider}`,
      kind: "chats" as const,
      label,
      emailAccountId: connection.emailAccountId,
      provider: connection.provider,
    };

    if (!connection.isConnected) {
      return async () => ({
        status: {
          ...baseStatus,
          state: "switched_off",
          count: 0,
          hasMore: false,
        },
        entries: [],
      });
    }

    return () =>
      withSourceTimeout(
        baseStatus,
        async () => {
          try {
            const hits = await searchChatMessages({
              emailAccountId: connection.emailAccountId,
              source: connection.provider,
              person,
              text,
              from,
              to,
              limit: limit + 1,
            });
            const hasMore = hits.length > limit;
            const page = hasMore ? hits.slice(0, limit) : hits;
            const entries = sortEntriesNewestFirst(
              page.map((hit) =>
                toChatEntry({
                  emailAccountId: connection.emailAccountId,
                  label,
                  hit,
                }),
              ),
            );

            return {
              status: {
                ...baseStatus,
                state: "ok",
                count: entries.length,
                hasMore,
              },
              entries,
            };
          } catch (error) {
            const failure = classifySourceError(error);
            logger.warn("Search chats failed", {
              emailAccountId: connection.emailAccountId,
              provider: connection.provider,
              state: failure.state,
              errorName: error instanceof Error ? error.name : "UnknownError",
            });
            return {
              status: {
                ...baseStatus,
                ...failure,
                count: 0,
                hasMore: false,
              },
              entries: [],
            };
          }
        },
        logger,
      );
  });
}

async function searchFilesSource({
  userId,
  emailAccountId,
  allowedAccountIds,
  text,
  person,
  from,
  to,
  limit,
  logger,
}: {
  userId: string;
  emailAccountId?: string;
  allowedAccountIds?: Set<string>;
  text?: string;
  person?: string;
  from?: Date;
  to?: Date;
  limit: number;
  logger: Logger;
}): Promise<SourceExecutionResult> {
  const baseStatus = {
    id: "files",
    kind: "files" as const,
    label: "Files",
  };

  return withSourceTimeout(
    baseStatus,
    async () => {
      try {
        const result = await searchStorageFiles({
          userId,
          emailAccountId,
          filters: {
            query: text,
            modifiedFrom: from,
            modifiedTo: to,
            senderEmail: person,
            limit,
          },
        });
        const visibleFiles = allowedAccountIds
          ? result.files.filter((file) =>
              allowedAccountIds.has(file.emailAccountId),
            )
          : result.files;
        const entries = sortEntriesNewestFirst(visibleFiles.map(toFileEntry));

        return {
          status: {
            ...baseStatus,
            state: "ok",
            count: entries.length,
            hasMore: Boolean(result.nextCursor),
          },
          entries,
        };
      } catch (error) {
        const failure = classifySourceError(error);
        logger.warn("Search files failed", {
          state: failure.state,
          errorName: error instanceof Error ? error.name : "UnknownError",
        });
        return {
          status: {
            ...baseStatus,
            ...failure,
            count: 0,
            hasMore: false,
          },
          entries: [],
        };
      }
    },
    logger,
  );
}

function buildTextPredicate(rawText?: string): ProviderMailboxSearch["text"] {
  const trimmed = rawText?.trim() ?? "";
  if (!trimmed) return;

  if (
    trimmed.length >= 2 &&
    trimmed.startsWith('"') &&
    trimmed.endsWith('"') &&
    trimmed.indexOf('"', 1) === trimmed.length - 1
  ) {
    const phrase = trimmed.slice(1, -1).trim();
    if (!phrase) return;
    return { kind: "text", field: "any", value: phrase, match: "phrase" };
  }

  const cleaned = trimmed.replace(/"/g, "").trim();
  if (!cleaned) return;
  return { kind: "text", field: "any", value: cleaned, match: "term" };
}

const DATE_ONLY_ISO_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

function parseSearchDate(
  value: Date | string | undefined,
  field: "from" | "to",
): Date | undefined {
  if (value === undefined) return;
  if (value instanceof Date) {
    if (Number.isNaN(value.getTime())) {
      throw new Error(`Invalid date for ${field}.`);
    }
    return value;
  }
  const trimmed = value.trim();
  if (!trimmed) return;
  let normalized = trimmed;
  if (DATE_ONLY_ISO_PATTERN.test(trimmed)) {
    normalized =
      field === "to" ? `${trimmed}T23:59:59.999Z` : `${trimmed}T00:00:00.000Z`;
  }
  const parsed = new Date(normalized);
  if (Number.isNaN(parsed.getTime())) {
    throw new Error(`"${value}" is not a valid ISO 8601 date for ${field}.`);
  }
  return parsed;
}

function normalizeSources(sources?: SearchSourceKind[]): SearchSourceKind[] {
  if (sources === undefined) return [...ALL_SOURCES];
  return [...new Set(sources)];
}

function normalizeAccountIds(
  emailAccountIds?: string[],
): Set<string> | undefined {
  if (!emailAccountIds || emailAccountIds.length === 0) return;
  const cleaned = emailAccountIds
    .map((id) => id.trim())
    .filter((id) => id.length > 0);
  return cleaned.length > 0 ? new Set(cleaned) : undefined;
}

function emptyResult(): SearchEverythingResult {
  return {
    items: [],
    sources: [],
    totals: {
      totalItems: 0,
      sourcesTotal: 0,
      sourcesDone: 0,
      sourcesOk: 0,
      hasMore: false,
    },
  };
}

function isExcludedMailMessage(message: ParsedMessage): boolean {
  if (message.labelIds?.some((label) => EXCLUDED_MAIL_LABELS.has(label))) {
    return true;
  }
  if (
    message.parentFolderType &&
    EXCLUDED_MAIL_LABELS.has(message.parentFolderType.toUpperCase())
  ) {
    return true;
  }
  return parsedMessageMetadata(message).roles.some((role) =>
    EXCLUDED_MAIL_ROLES.has(role),
  );
}

function toEmailEntry(account: LinkedAccount, message: ParsedMessage) {
  const timestampMs = getMessageTimestamp(message);
  const date =
    timestampMs > 0
      ? new Date(timestampMs).toISOString()
      : message.date || null;
  const location: SearchEmailLocation = {
    emailAccountId: account.id,
    account: account.email,
    messageId: message.id,
    threadId: message.threadId,
    ...(message.externalUrl ? { externalUrl: message.externalUrl } : {}),
  };
  const item: SearchItem = {
    kind: "email",
    id: message.id,
    account: account.email,
    accounts: [account.email],
    title: message.subject || "",
    people: collectEmailPeople(message),
    date,
    snippet: truncateSnippet(message.snippet || ""),
    threadId: message.threadId || null,
    open: {
      kind: "email",
      emailAccountId: account.id,
      messageId: message.id,
      threadId: message.threadId,
      ...(message.externalUrl ? { externalUrl: message.externalUrl } : {}),
      locations: [location],
    },
  };

  return {
    dedupeKey: emailDedupeKey(account.id, message),
    item,
    timestampMs: timestampMs > 0 ? timestampMs : Number.NEGATIVE_INFINITY,
  };
}

function emailDedupeKey(
  emailAccountId: string,
  message: ParsedMessage,
): string {
  const rfc822Id = message.headers["message-id"]
    ?.trim()
    .replace(/^<|>$/g, "")
    .trim();
  if (rfc822Id) return `email-msgid:${rfc822Id.toLowerCase()}`;
  return `email:${emailAccountId}:${message.id}`;
}

function formatChatSourceLabel(
  provider: ChatReadProvider,
  workspaceName: string | null,
): string {
  const providerLabel = provider === "SLACK" ? "Slack" : "Teams";
  const trimmedWorkspace = workspaceName?.trim();
  return trimmedWorkspace
    ? `${providerLabel} (${trimmedWorkspace})`
    : providerLabel;
}

function toChatEntry({
  emailAccountId,
  label,
  hit,
}: {
  emailAccountId: string;
  label: string;
  hit: ChatReadSearchHit;
}) {
  const providerLabel = hit.provider === "SLACK" ? "Slack" : "Teams";
  const sender = hit.senderName?.trim() || hit.senderId?.trim() || null;
  const timestampMs = hit.sentAt.getTime();
  const item: SearchItem = {
    kind: "chat",
    id: hit.id,
    account: label,
    accounts: [label],
    title: hit.conversationName?.trim() || sender || providerLabel,
    people: sender ? [sender] : [],
    date: Number.isNaN(timestampMs) ? null : hit.sentAt.toISOString(),
    snippet: truncateSnippet(hit.text),
    threadId: hit.conversationId,
    open: {
      kind: "chat",
      emailAccountId,
      provider: hit.provider,
      conversationId: hit.conversationId,
      messageId: hit.id,
      threadId: hit.threadId,
      permalink: hit.permalink,
    },
  };

  return {
    dedupeKey: hit.providerMessageId
      ? `chat:${hit.provider}:${hit.providerMessageId}`
      : `chat:${hit.id}`,
    item,
    timestampMs: Number.isNaN(timestampMs)
      ? Number.NEGATIVE_INFINITY
      : timestampMs,
  };
}

function toFileEntry(
  file: Awaited<ReturnType<typeof searchStorageFiles>>["files"][number],
) {
  const timestampMs = file.modifiedAt?.getTime() ?? Number.NaN;
  const item: SearchItem = {
    kind: "file",
    id: file.id,
    account: file.sourceLabel,
    accounts: [file.sourceLabel],
    title: file.name,
    people: [],
    date:
      file.modifiedAt && !Number.isNaN(timestampMs)
        ? file.modifiedAt.toISOString()
        : null,
    snippet: truncateSnippet(file.folder ?? ""),
    threadId: null,
    open: {
      kind: "file",
      emailAccountId: file.emailAccountId,
      fileId: file.id,
      source: file.source,
      url: file.link,
      folder: file.folder,
      sourceMessageId: file.sourceMessageId,
    },
  };

  return {
    dedupeKey: `file:${file.id}`,
    item,
    timestampMs: Number.isNaN(timestampMs)
      ? Number.NEGATIVE_INFINITY
      : timestampMs,
  };
}

function collectEmailPeople(message: ParsedMessage): string[] {
  const seen = new Set<string>();
  const people: string[] = [];
  for (const field of [
    message.headers.from,
    message.headers.to,
    message.headers.cc,
  ]) {
    if (!field) continue;
    for (const address of splitRecipientList(field)) {
      const normalized = address.toLowerCase();
      if (seen.has(normalized)) continue;
      seen.add(normalized);
      people.push(address);
    }
  }
  return people;
}

function truncateSnippet(value: string): string {
  const collapsed = value.replace(/\s+/g, " ").trim();
  if (collapsed.length <= MAX_SNIPPET_LENGTH) return collapsed;
  return `${collapsed.slice(0, MAX_SNIPPET_LENGTH - 1)}…`;
}

function sortEntriesNewestFirst<T extends { timestampMs: number }>(
  entries: T[],
): T[] {
  return [...entries].sort((a, b) => b.timestampMs - a.timestampMs);
}

function mergeDuplicateItem(
  existing: SearchItem,
  duplicate: SearchItem,
): SearchItem {
  const accounts = [...existing.accounts];
  for (const account of duplicate.accounts) {
    if (!accounts.includes(account)) accounts.push(account);
  }

  let open = existing.open;
  if (existing.open.kind === "email" && duplicate.open.kind === "email") {
    const locations = [...existing.open.locations];
    for (const location of duplicate.open.locations) {
      const alreadyPresent = locations.some(
        (loc) =>
          loc.emailAccountId === location.emailAccountId &&
          loc.messageId === location.messageId,
      );
      if (!alreadyPresent) locations.push(location);
    }
    open = { ...existing.open, locations };
  }

  return {
    ...existing,
    accounts,
    open,
  };
}

function recordStreamedEntries(
  streamedByKey: Map<string, SearchItem>,
  entries: SourceExecutionResult["entries"],
): { added: SearchItem[]; merged: SearchItemMerge[] } {
  const added: SearchItem[] = [];
  const merged: SearchItemMerge[] = [];

  for (const entry of entries) {
    const existing = streamedByKey.get(entry.dedupeKey);
    if (!existing) {
      streamedByKey.set(entry.dedupeKey, entry.item);
      added.push(entry.item);
      continue;
    }

    const updated = mergeDuplicateItem(existing, entry.item);
    streamedByKey.set(entry.dedupeKey, updated);
    if (
      updated.accounts.length !== existing.accounts.length ||
      (updated.open.kind === "email" &&
        existing.open.kind === "email" &&
        updated.open.locations.length !== existing.open.locations.length)
    ) {
      merged.push({
        id: updated.id,
        accounts: updated.accounts,
        open: updated.open,
      });
    }
  }

  return { added, merged };
}

function mergeCompletedEntries(results: SourceExecutionResult[]): SearchItem[] {
  // Collapse duplicates in deterministic source order so concurrent arrival
  // order never changes which copy is canonical or swaps within-source order.
  const byKey = new Map<string, IndexedSearchEntry>();

  results.forEach((result, sourceOrder) => {
    result.entries.forEach((entry, itemOrder) => {
      const existing = byKey.get(entry.dedupeKey);
      if (!existing) {
        byKey.set(entry.dedupeKey, {
          dedupeKey: entry.dedupeKey,
          item: entry.item,
          timestampMs: entry.timestampMs,
          sourceOrder,
          itemOrder,
        });
        return;
      }
      existing.item = mergeDuplicateItem(existing.item, entry.item);
    });
  });

  return [...byKey.values()]
    .sort((a, b) => {
      if (b.timestampMs !== a.timestampMs) return b.timestampMs - a.timestampMs;
      if (a.sourceOrder !== b.sourceOrder) return a.sourceOrder - b.sourceOrder;
      return a.itemOrder - b.itemOrder;
    })
    .map((entry) => entry.item);
}

type SourceBaseStatus = Omit<
  SearchSourceStatus,
  "state" | "count" | "hasMore" | "retryAt" | "retryAfterSeconds"
>;

function withSourceTimeout(
  baseStatus: SourceBaseStatus,
  operation: () => Promise<SourceExecutionResult>,
  logger: Logger,
): Promise<SourceExecutionResult> {
  return new Promise<SourceExecutionResult>((resolve) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      logger.warn("Search source timed out", {
        sourceId: baseStatus.id,
        kind: baseStatus.kind,
      });
      resolve({
        status: {
          ...baseStatus,
          state: "slow",
          count: 0,
          hasMore: false,
        },
        entries: [],
      });
    }, SOURCE_TIMEOUT_MS);

    operation()
      .then((result) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(result);
      })
      .catch((error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        const failure = classifySourceError(error, baseStatus.provider);
        logger.warn("Search source failed", {
          sourceId: baseStatus.id,
          kind: baseStatus.kind,
          state: failure.state,
          errorName: error instanceof Error ? error.name : "UnknownError",
        });
        resolve({
          status: {
            ...baseStatus,
            ...failure,
            count: 0,
            hasMore: false,
          },
          entries: [],
        });
      });
  });
}

function classifySourceError(
  error: unknown,
  provider?: string,
): {
  state: "busy" | "link_expired" | "error";
  retryAt?: string;
  retryAfterSeconds?: number;
} {
  const rateLimitProvider = toRateLimitProvider(provider);

  if (isRateLimitError(error, rateLimitProvider)) {
    const retryAfterSeconds =
      getProviderRateLimitRetryAfterSeconds({
        error,
        provider: isProviderRateLimitModeError(error)
          ? error.provider
          : rateLimitProvider,
      }) ?? DEFAULT_BUSY_RETRY_SECONDS;
    const retryAt =
      isProviderRateLimitModeError(error) && error.retryAt
        ? error.retryAt
        : new Date(Date.now() + retryAfterSeconds * 1000).toISOString();
    return {
      state: "busy",
      retryAt,
      retryAfterSeconds,
    };
  }

  if (isExpiredLinkError(error, rateLimitProvider)) {
    return { state: "link_expired" };
  }

  return { state: "error" };
}

function isRateLimitError(
  error: unknown,
  provider: "google" | "microsoft" | null,
): boolean {
  if (isProviderRateLimitModeError(error)) return true;
  if (
    isGmailRateLimitExceededError(error) ||
    isGmailQuotaExceededError(error) ||
    isOutlookThrottlingError(error)
  ) {
    return true;
  }
  if (provider === "google") {
    return isGmailRetryableError(extractGmailErrorInfo(error)).isRateLimit;
  }
  if (provider === "microsoft") {
    return isOutlookRetryableError(extractOutlookErrorInfo(error)).isRateLimit;
  }
  return (
    extractGmailErrorInfo(error).status === 429 ||
    extractOutlookErrorInfo(error).status === 429
  );
}

function isExpiredLinkError(
  error: unknown,
  provider: "google" | "microsoft" | null,
): boolean {
  if (
    provider &&
    classifyEmailAccountProviderIssue({ error, provider }) !== null
  ) {
    return true;
  }
  if (isInvalidGrantError(error) || isOutlookAccessDeniedError(error)) {
    return true;
  }
  const message = getErrorMessage(error) ?? "";
  if (
    message === "No refresh token" ||
    message.includes("Microsoft authorization has expired") ||
    message.includes("Invalid access token") ||
    message.includes("No access token")
  ) {
    return true;
  }
  return (
    extractGmailErrorInfo(error).status === 401 ||
    extractOutlookErrorInfo(error).status === 401
  );
}

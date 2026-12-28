import type { ChatReadProvider } from "@/generated/prisma/enums";
import { ImapConnectionError } from "@/utils/imap/errors";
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
import type { StorageFile } from "@/generated/prisma/client";
import {
  FILE_SOURCES,
  fileConnectionKey,
} from "@/utils/engine/store-feeds/files";
import { toFileEntry, truncateSnippet } from "@/utils/search/file-entry";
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
import { MailboxBusyError } from "@/utils/mcp/mailbox-budget";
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
import { getEngineConfig } from "@/utils/engine/config";
import { EngineHttpError } from "@/utils/engine/client";
import { type IndexFreshness, indexFreshness } from "@/utils/engine/freshness";
import { searchEngine } from "@/utils/engine/search";
import type {
  EngineItem,
  EngineItemKind,
  SearchRequest,
} from "@/utils/engine/types";
import {
  type CalendarAccount,
  type EngineRowContext,
  type EngineSearchRow,
  fileLedgerKey,
  isFullAddress,
  lineForSource,
  personWordsOf,
  searchFold,
  sourcesForKind,
  whyForLiveRow,
} from "@/utils/search/engine-sources";
import { isFullSearchDate } from "@/utils/search/search-words";
import { searchStorageFiles } from "@/utils/storage-ledger/search";
import type { ParsedMessage } from "@/utils/types";

const DEFAULT_SEARCH_LIMIT = 10;
const SOURCE_TIMEOUT_MS = 8000;
const INDEX_TIMEOUT_MS = 3000;
const INDEX_PAGE_LIMIT = 500;
const CONVERSATION_MAX_PAGES = 5;
const CONVERSATION_BUDGET_MS = 8000;
const FRESHNESS_WAIT_MS = 500;
const INDEX_MAX_ROWS = 200;
const DEFAULT_BUSY_RETRY_SECONDS = 30;
const ALL_SOURCES: readonly SearchSourceKind[] = [
  "mail",
  "chats",
  "files",
  "events",
];
const EXCLUDED_MAIL_ROLES = new Set(["draft", "spam", "trash"]);
const EXCLUDED_MAIL_LABELS = new Set(["DRAFT", "SPAM", "TRASH"]);

export type SearchSourceKind = "mail" | "chats" | "files" | "events" | "index";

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
  // Only the index source sets this: per screen group, how many rows are shown
  // and what the engine counts in total (null when it cannot be trusted).
  indexGroups?: {
    kind: "email" | "chat" | "file" | "event";
    shown: number;
    total: number | null;
    more: boolean;
  }[];
  // Only the index source sets this: how far behind indexing is.
  freshness?: IndexFreshness;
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
    }
  | {
      kind: "event";
      emailAccountId: string;
      url: string | null;
    };

export type SearchItemWhy =
  | { kind: "title" }
  | { kind: "label"; name: string }
  | { kind: "person"; name: string }
  | { kind: "fileName" }
  | { kind: "inside" };

export type SearchItem = {
  kind: "email" | "chat" | "file" | "event";
  id: string;
  account: string;
  accounts: string[];
  title: string;
  people: string[];
  date: string | null;
  snippet: string;
  threadId: string | null;
  open: SearchItemOpen;
  // Why the row matched, shown only while the engine is on.
  why?: SearchItemWhy;
  // The conversation key for the whole-conversation button, exactly as written.
  conversation?: string;
  // An event's own window and place; only an event row carries it.
  event?: {
    start: string | null;
    end: string | null;
    allDay: boolean;
    place: string | null;
  };
};

export type SearchItemMerge = {
  id: string;
  kind?: SearchItem["kind"];
  accounts: string[];
  open: SearchItemOpen;
  why?: SearchItemWhy;
  conversation?: string;
  snippet?: string;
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

export class SearchValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SearchValidationError";
  }
}

export type SearchEverythingInput = {
  userId: string;
  text?: string;
  person?: string;
  from?: Date | string;
  to?: Date | string;
  sources?: SearchSourceKind[];
  limit?: number;
  emailAccountIds?: string[];
  // Whole conversation: the engine alone is asked, by thread key.
  thread?: string;
  signal?: AbortSignal;
  logger: Logger;
  // AI tools pass a budgeted factory; the person's own screen keeps the
  // unbudgeted default.
  createProvider?: typeof createEmailProvider;
  onSourceResult?: (event: SearchSourceEvent) => void;
};

type LinkedAccount = Awaited<ReturnType<typeof listMcpEmailAccounts>>[number];

type IndexedSearchEntry = {
  dedupeKey: string;
  item: SearchItem;
  timestampMs: number;
  arrivalOrder: number;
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

type TimedOutcome<T> = { kind: "ok"; value: T } | { kind: "timeout" };

export async function searchEverything(
  input: SearchEverythingInput,
): Promise<SearchEverythingResult> {
  input.signal?.throwIfAborted();
  if (
    input.thread &&
    !getEngineConfig() &&
    !input.text?.trim() &&
    !input.person?.trim() &&
    !input.from &&
    !input.to
  ) {
    // Nothing else to search by and no index to ask: say so, never "no results".
    throw new SearchValidationError("The index is not available.");
  }
  if (input.thread && getEngineConfig()) {
    return searchConversation(
      input.userId,
      input.thread,
      input.signal,
      input.logger,
      input.createProvider
        ? Math.max(1, Math.trunc(input.limit ?? DEFAULT_SEARCH_LIMIT))
        : undefined,
    );
  }
  const textPredicate = buildTextPredicate(input.text);
  const person = input.person?.trim() || undefined;
  const from = parseSearchDate(input.from, "from");
  const to = parseSearchDate(input.to, "to");
  const requestedSources = normalizeSources(input.sources);

  // A person of only quotes or backslashes is no criterion at all.
  const personGiven = Boolean(person?.replace(/["\\]/g, "").trim());
  if (
    (!textPredicate && !personGiven && !from && !to) ||
    requestedSources.length === 0
  ) {
    return emptyResult();
  }

  const limit = Math.max(1, Math.trunc(input.limit ?? DEFAULT_SEARCH_LIMIT));
  const requestedAccountIds = normalizeAccountIds(input.emailAccountIds);
  const deadlineAt = Date.now() + SOURCE_TIMEOUT_MS;

  const engineOn = Boolean(getEngineConfig());
  const whyCtx: EngineRowContext = {
    accounts: new Map(),
    person,
    queryWords: (textPredicate?.value ?? "")
      .split(/\s+/)
      .filter(Boolean)
      .map(searchFold),
    personWords: personWordsOf(person),
  };
  // The AI tool passes a budgeted provider factory; the screen keeps 200 rows.
  const indexCap = input.createProvider ? limit : INDEX_MAX_ROWS;

  const searchAbort = new AbortController();
  const onParentAbort = () => {
    searchAbort.abort(input.signal?.reason);
  };
  input.signal?.addEventListener("abort", onParentAbort, { once: true });

  const mailboxSearch: ProviderMailboxSearch = {
    mailbox: "all",
    ...(textPredicate ? { text: textPredicate } : {}),
    ...(person ? { person } : {}),
    ...(from ? { after: from } : {}),
    ...(to ? { before: to } : {}),
    excludedRoles: ["draft", "spam", "trash"],
  };

  const mergedByKey = new Map<string, IndexedSearchEntry[]>();
  let itemsSoFar = 0;
  let sourcesDone = 0;
  // Events have no live source of their own: the index answers for them, and
  // runIndex counts that one source below.
  let sourcesTotal = requestedSources.filter(
    (source) => source !== "events",
  ).length;

  let mailStatuses: SearchSourceStatus[] = [];
  let chatStatuses: SearchSourceStatus[] = [];
  let fileStatuses: SearchSourceStatus[] = [];
  let indexStatuses: SearchSourceStatus[] = [];
  let resolvedAccounts: LinkedAccount[] | undefined;

  const recordSourceResult = (result: SourceExecutionResult) => {
    if (searchAbort.signal.aborted) return;
    const arrivalOrder = sourcesDone;
    sourcesDone += 1;

    const { added, merged } = recordArrivedEntries(
      mergedByKey,
      result.entries,
      arrivalOrder,
      engineOn,
      whyCtx,
    );
    itemsSoFar += added.length;

    if (input.onSourceResult) {
      input.onSourceResult({
        type: "source",
        source: result.status,
        items: added,
        merged,
        totals: {
          itemsSoFar,
          sourcesDone,
          sourcesTotal,
        },
      });
    }
  };

  const runMailForAccounts = async (accounts: LinkedAccount[]) => {
    if (accounts.length === 0) {
      const result: SourceExecutionResult = {
        status: {
          id: "mail",
          kind: "mail",
          label: "Mail",
          state: "switched_off",
          count: 0,
          hasMore: false,
        },
        entries: [],
      };
      mailStatuses = [result.status];
      recordSourceResult(result);
      return;
    }

    sourcesTotal += accounts.length - 1;
    mailStatuses = new Array<SearchSourceStatus>(accounts.length);
    await Promise.all(
      accounts.map(async (account, index) => {
        const result = await searchMailbox({
          userId: input.userId,
          account,
          mailboxSearch,
          limit,
          deadlineAt,
          signal: searchAbort.signal,
          logger: input.logger,
          createProvider: input.createProvider ?? createEmailProvider,
        });
        mailStatuses[index] = result.status;
        recordSourceResult(result);
      }),
    );
  };

  const runChats = async (accountIds?: string[]) => {
    if (!isChatReadEnabled() || (accountIds && accountIds.length === 0)) {
      const result: SourceExecutionResult = {
        status: {
          id: "chats",
          kind: "chats",
          label: "Chats",
          state: "switched_off",
          count: 0,
          hasMore: false,
        },
        entries: [],
      };
      chatStatuses = [result.status];
      recordSourceResult(result);
      return;
    }

    let connections: ChatConnectionRow[];
    try {
      const outcome = await awaitWithBudget(
        prisma.chatReadConnection.findMany({
          where: accountIds
            ? {
                emailAccountId: { in: accountIds },
                emailAccount: { userId: input.userId },
              }
            : { emailAccount: { userId: input.userId } },
          select: {
            id: true,
            emailAccountId: true,
            provider: true,
            isConnected: true,
            workspaceName: true,
          },
        }),
        deadlineAt,
        searchAbort.signal,
      );
      if (outcome.kind === "timeout") {
        input.logger.warn("Search source timed out", {
          sourceId: "chats",
          kind: "chats",
        });
        const result: SourceExecutionResult = {
          status: {
            id: "chats",
            kind: "chats",
            label: "Chats",
            state: "slow",
            count: 0,
            hasMore: false,
          },
          entries: [],
        };
        chatStatuses = [result.status];
        recordSourceResult(result);
        return;
      }
      connections = [...(outcome.value ?? [])];
    } catch (error) {
      if (searchAbort.signal.aborted) throw error;
      input.logger.warn("Failed to list chat connections for search", {
        errorName: error instanceof Error ? error.name : "UnknownError",
      });
      const result: SourceExecutionResult = {
        status: {
          id: "chats",
          kind: "chats",
          label: "Chats",
          state: "error",
          count: 0,
          hasMore: false,
        },
        entries: [],
      };
      chatStatuses = [result.status];
      recordSourceResult(result);
      return;
    }

    if (connections.length === 0) {
      const result: SourceExecutionResult = {
        status: {
          id: "chats",
          kind: "chats",
          label: "Chats",
          state: "switched_off",
          count: 0,
          hasMore: false,
        },
        entries: [],
      };
      chatStatuses = [result.status];
      recordSourceResult(result);
      return;
    }

    sourcesTotal += connections.length - 1;
    chatStatuses = new Array<SearchSourceStatus>(connections.length);
    await Promise.all(
      connections.map(async (connection, index) => {
        const result = await searchChatConnection({
          connection,
          text: textPredicate?.value,
          person: personGiven ? person : undefined,
          from,
          to,
          limit,
          deadlineAt,
          signal: searchAbort.signal,
          logger: input.logger,
        });
        chatStatuses[index] = result.status;
        recordSourceResult(result);
      }),
    );
  };

  const runFiles = async (
    scope: { emailAccountId?: string; emailAccountIds?: string[] } = {},
  ) => {
    const result = await searchFilesSource({
      userId: input.userId,
      emailAccountId: scope.emailAccountId,
      emailAccountIds: scope.emailAccountIds,
      text: textPredicate?.value,
      person: personGiven ? person : undefined,
      from,
      to,
      limit,
      deadlineAt,
      signal: searchAbort.signal,
      logger: input.logger,
    });
    fileStatuses = [result.status];
    recordSourceResult(result);
  };

  const runIndex = async () => {
    if (!engineOn) return;
    sourcesTotal += 1;
    const result = await searchIndexSource({
      userId: input.userId,
      requestedSources,
      requestedAccountIds,
      textPredicate,
      person: personGiven ? person : undefined,
      from,
      to,
      cap: indexCap,
      signal: searchAbort.signal,
      logger: input.logger,
    });
    indexStatuses = [result.status];
    recordSourceResult(result);
  };

  const listAccountsWithBudget = () =>
    awaitWithBudget(
      listMcpEmailAccounts(input.userId),
      deadlineAt,
      searchAbort.signal,
    ).catch((error) => {
      if (!searchAbort.signal.aborted) {
        searchAbort.abort(error);
      }
      throw error;
    });

  try {
    if (requestedAccountIds) {
      // Chats and files start at once, scoped by userId, without waiting for
      // the mailbox list; only mail needs the resolved accounts.
      const ids = [...requestedAccountIds];
      const branches: Array<Promise<void>> = [];
      if (requestedSources.includes("chats")) {
        branches.push(runChats(ids));
      }
      if (requestedSources.includes("files")) {
        branches.push(
          runFiles(
            ids.length === 1
              ? { emailAccountId: ids[0] }
              : { emailAccountIds: ids },
          ),
        );
      }
      if (requestedSources.includes("mail")) {
        branches.push(
          (async () => {
            const accountsOutcome = await listAccountsWithBudget();
            if (accountsOutcome.kind === "timeout") {
              input.logger.warn("Search source timed out", {
                sourceId: "mail",
                kind: "mail",
              });
              const result: SourceExecutionResult = {
                status: {
                  id: "mail",
                  kind: "mail",
                  label: "Mail",
                  state: "slow",
                  count: 0,
                  hasMore: false,
                },
                entries: [],
              };
              mailStatuses = [result.status];
              recordSourceResult(result);
              return;
            }
            const accounts = accountsOutcome.value.filter((account) =>
              requestedAccountIds.has(account.id),
            );
            resolvedAccounts = accounts;
            await runMailForAccounts(accounts);
          })(),
        );
      }
      branches.push(runIndex());
      await Promise.all(branches);
    } else {
      const branches: Array<Promise<void>> = [];
      if (requestedSources.includes("mail")) {
        branches.push(
          (async () => {
            const accountsOutcome = await listAccountsWithBudget();
            if (accountsOutcome.kind === "timeout") {
              input.logger.warn("Search source timed out", {
                sourceId: "mail",
                kind: "mail",
              });
              const result: SourceExecutionResult = {
                status: {
                  id: "mail",
                  kind: "mail",
                  label: "Mail",
                  state: "slow",
                  count: 0,
                  hasMore: false,
                },
                entries: [],
              };
              mailStatuses = [result.status];
              recordSourceResult(result);
              return;
            }
            resolvedAccounts = accountsOutcome.value;
            await runMailForAccounts(accountsOutcome.value);
          })(),
        );
      }
      if (requestedSources.includes("chats")) {
        branches.push(runChats());
      }
      if (requestedSources.includes("files")) {
        branches.push(runFiles());
      }
      branches.push(runIndex());
      await Promise.all(branches);
    }

    input.signal?.throwIfAborted();
  } finally {
    input.signal?.removeEventListener("abort", onParentAbort);
  }

  const orderedChatStatuses = sortChatStatuses(chatStatuses, resolvedAccounts);
  const items = finalizeMergedEntries(mergedByKey);
  const sources = [
    ...mailStatuses,
    ...orderedChatStatuses,
    ...fileStatuses,
    ...indexStatuses,
  ];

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
  deadlineAt,
  signal: parentSignal,
  logger,
  createProvider,
}: {
  userId: string;
  account: LinkedAccount;
  mailboxSearch: ProviderMailboxSearch;
  limit: number;
  deadlineAt: number;
  signal?: AbortSignal;
  logger: Logger;
  createProvider: typeof createEmailProvider;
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
    async (signal) => {
      try {
        signal.throwIfAborted();
        const resolved = await resolveMcpEmailAccount({
          userId,
          emailAccountId: account.id,
        });
        signal.throwIfAborted();
        const emailProvider = await createProvider({
          emailAccountId: resolved.id,
          provider: resolved.provider,
          logger,
        });
        signal.throwIfAborted();
        const excludedFolderErrors: unknown[] = [];
        const searchResult = await emailProvider.searchMessages({
          query: "",
          mailboxSearch,
          maxResults: limit,
          format: "metadata",
          retryRateLimits: false,
          signal,
          onFolderError: (folder, error) => {
            if (folder === "junkemail" || folder === "deleteditems") {
              excludedFolderErrors.push(error);
            }
          },
        });
        signal.throwIfAborted();
        if (excludedFolderErrors.length > 0) {
          const rateLimitProvider = toRateLimitProvider(account.provider);
          const rateLimitError = excludedFolderErrors.find((error) =>
            isRateLimitError(error, rateLimitProvider),
          );
          throw rateLimitError ?? excludedFolderErrors[0];
        }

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
        if (signal.aborted) throw error;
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
    remainingTimeoutMs(deadlineAt),
    parentSignal,
  );
}

type ChatConnectionRow = {
  id: string;
  emailAccountId: string;
  provider: ChatReadProvider;
  isConnected: boolean;
  workspaceName: string | null;
};

async function searchChatConnection({
  connection,
  text,
  person,
  from,
  to,
  limit,
  deadlineAt,
  signal: parentSignal,
  logger,
}: {
  connection: ChatConnectionRow;
  text?: string;
  person?: string;
  from?: Date;
  to?: Date;
  limit: number;
  deadlineAt: number;
  signal?: AbortSignal;
  logger: Logger;
}): Promise<SourceExecutionResult> {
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
    return {
      status: {
        ...baseStatus,
        state: "switched_off",
        count: 0,
        hasMore: false,
      },
      entries: [],
    };
  }

  return withSourceTimeout(
    baseStatus,
    async (signal) => {
      try {
        signal.throwIfAborted();
        const hits = await searchChatMessages({
          emailAccountId: connection.emailAccountId,
          source: connection.provider,
          person,
          text,
          from,
          to,
          limit: limit + 1,
          signal,
        });
        signal.throwIfAborted();
        const hasMore = hits.length > limit;
        const page = hasMore ? hits.slice(0, limit) : hits;
        const entries = sortEntriesNewestFirst(
          page.map((hit) =>
            toChatEntry({
              connectionId: connection.id,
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
        if (signal.aborted) throw error;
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
    remainingTimeoutMs(deadlineAt),
    parentSignal,
  );
}

async function searchFilesSource({
  userId,
  emailAccountId,
  emailAccountIds,
  text,
  person,
  from,
  to,
  limit,
  deadlineAt,
  signal: parentSignal,
  logger,
}: {
  userId: string;
  emailAccountId?: string;
  emailAccountIds?: string[];
  text?: string;
  person?: string;
  from?: Date;
  to?: Date;
  limit: number;
  deadlineAt: number;
  signal?: AbortSignal;
  logger: Logger;
}): Promise<SourceExecutionResult> {
  const baseStatus = {
    id: "files",
    kind: "files" as const,
    label: "Files",
  };

  return withSourceTimeout(
    baseStatus,
    async (signal) => {
      try {
        signal.throwIfAborted();
        const result = await searchStorageFiles({
          userId,
          emailAccountId,
          ...(emailAccountIds ? { emailAccountIds } : {}),
          filters: {
            query: text,
            modifiedFrom: from,
            modifiedTo: to,
            senderEmail: person,
            limit,
          },
          signal,
        });
        signal.throwIfAborted();
        const entries = sortEntriesNewestFirst(result.files.map(toFileEntry));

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
        if (signal.aborted) throw error;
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
    remainingTimeoutMs(deadlineAt),
    parentSignal,
  );
}

// The index is one more source, started with the live ones. It gets 3 seconds
// in all (removals and further pages included); then its request stops and the
// pages already read are used. A failure leaves the live results standing and
// logs only the engine's code.
async function searchIndexSource({
  userId,
  requestedSources,
  requestedAccountIds,
  textPredicate,
  person: rawPerson,
  from,
  to,
  cap,
  signal: parentSignal,
  logger,
}: {
  userId: string;
  requestedSources: SearchSourceKind[];
  requestedAccountIds?: Set<string>;
  textPredicate?: ProviderMailboxSearch["text"];
  person?: string;
  from?: Date;
  to?: Date;
  cap: number;
  signal?: AbortSignal;
  logger: Logger;
}): Promise<SourceExecutionResult> {
  // The engine compares words, so quotes and backslashes are not part of them.
  const person =
    rawPerson?.replace(/["\\]/g, " ").replace(/\s+/g, " ").trim() || undefined;
  const baseStatus = { id: "index", kind: "index" as const, label: "Index" };
  const off: SourceExecutionResult = {
    status: { ...baseStatus, state: "switched_off", count: 0, hasMore: false },
    entries: [],
  };

  const groups: {
    kind: EngineItemKind;
    group: "email" | "chat" | "file" | "event";
  }[] = [];
  if (requestedSources.includes("mail"))
    groups.push({ kind: "email", group: "email" });
  if (requestedSources.includes("files"))
    groups.push({ kind: "file", group: "file" });
  if (requestedSources.includes("chats"))
    groups.push({ kind: "message", group: "chat" });
  if (requestedSources.includes("events"))
    groups.push({ kind: "event", group: "event" });
  const active = groups.filter((g) => sourcesForKind(g.kind).length > 0);
  if (active.length === 0) return off;

  const phrase =
    textPredicate?.match === "phrase" ? textPredicate.value : undefined;
  const terms = textPredicate?.match === "term" ? textPredicate.value : "";
  const fullAddress = person ? isFullAddress(person) : false;
  const personInQuery = person && !fullAddress ? person : "";
  const queryText = [terms, personInQuery].filter(Boolean).join(" ");
  const queryWords = queryText.split(/\s+/).filter(Boolean).map(searchFold);
  const personWords = person && !fullAddress ? personWordsOf(person) : [];
  const dates =
    from || to
      ? {
          ...(from ? { from: from.toISOString() } : {}),
          ...(to ? { to: to.toISOString() } : {}),
        }
      : undefined;

  const controller = new AbortController();
  const deadlineAt = Date.now() + INDEX_TIMEOUT_MS;
  const timer = setTimeout(
    () => controller.abort(new DOMException("Index timed out", "TimeoutError")),
    INDEX_TIMEOUT_MS,
  );
  const onParentAbort = () => controller.abort(parentSignal?.reason);
  parentSignal?.addEventListener("abort", onParentAbort, { once: true });

  const accounts = new Map<string, string>();
  const calendars = new Map<string, CalendarAccount>();
  const indexGroups: NonNullable<SearchSourceStatus["indexGroups"]> = [];
  const entries: SourceExecutionResult["entries"] = [];
  let failed = false;
  const logCode = (error: unknown) => {
    if (parentSignal?.aborted) return;
    const code =
      error instanceof EngineHttpError
        ? error.code
        : error instanceof Error &&
            (error.name === "TimeoutError" || error.name === "AbortError")
          ? "timeout"
          : "unreachable";
    logger.warn("Search index failed", { code });
  };

  try {
    const accountRows = await raceIndexDeadline(
      prisma.emailAccount.findMany({
        where: { userId },
        select: { id: true, email: true },
      }),
      deadlineAt,
      controller.signal,
    );
    for (const row of accountRows) accounts.set(row.id, row.email);
    if (active.some((group) => group.group === "event")) {
      const calendarRows = await raceIndexDeadline(
        prisma.calendarConnection.findMany({
          where: { emailAccount: { userId } },
          select: { id: true, email: true, emailAccountId: true },
        }),
        deadlineAt,
        controller.signal,
      );
      for (const row of calendarRows)
        calendars.set(row.id, {
          emailAccountId: row.emailAccountId,
          email: row.email,
        });
    }

    await Promise.all(
      active.map(async ({ kind, group }) => {
        const request: SearchRequest = {
          ...(queryText ? { query: queryText } : {}),
          filters: {
            kinds: [kind],
            source: sourcesForKind(kind),
            ...(phrase ? { subject: phrase } : {}),
            ...(fullAddress && person
              ? { people: [person.toLowerCase()] }
              : {}),
            ...(dates ? { dates } : {}),
          },
          limit: INDEX_PAGE_LIMIT,
        };
        const kept: EngineSearchRow[] = [];
        const files = new Map<string, StorageFile>();
        let cursor: string | undefined;
        let engineTotal: number | null = 0;
        let dropped = false;
        try {
          do {
            const result = await raceIndexDeadline(
              searchEngine(
                userId,
                { ...request, ...(cursor ? { cursor } : {}) },
                { signal: controller.signal },
              ),
              deadlineAt,
              controller.signal,
            );
            const connMap = new Map(
              result.connections.map((c) => [c.id, c.sourceRowId]),
            );
            if (result.groups === null) {
              engineTotal = null;
            } else if (engineTotal !== null) {
              engineTotal = result.groups
                .filter((g) => g.kind === kind)
                .reduce((sum, g) => sum + g.count, 0);
            }
            const pageRows: EngineSearchRow[] = [];
            for (const item of result.items) {
              const sourceRowId = connMap.get(item.connection_id);
              if (!sourceRowId) {
                dropped = true;
                continue;
              }
              // A calendar row lives on a CalendarConnection, so its mailbox is
              // the one that connection belongs to. A connection of this
              // person's that is gone takes its events with it.
              const mailboxId =
                item.source === "calendar"
                  ? calendars.get(sourceRowId)?.emailAccountId
                  : sourceRowId;
              if (!mailboxId) {
                dropped = true;
                continue;
              }
              if (
                requestedAccountIds &&
                !isDriveRow(item) &&
                !requestedAccountIds.has(mailboxId)
              ) {
                dropped = true;
                continue;
              }
              if (
                personWords.length > 0 &&
                !(
                  personWords.every((w) =>
                    item.matched.includes(`query:${w}:person`),
                  ) && oneEntryHasWords(item, personWords)
                )
              ) {
                dropped = true;
                continue;
              }
              pageRows.push({ ...item, source_row_id: sourceRowId });
            }
            // Drive files open through the person's own ledger rows, so rows
            // without one, or outside the chosen mailboxes, do not count.
            const pageFiles = await raceIndexDeadline(
              loadLedgerFiles(userId, pageRows),
              deadlineAt,
              controller.signal,
            );
            for (const [key, file] of pageFiles) files.set(key, file);
            for (const row of pageRows) {
              if (isDriveRow(row)) {
                const file = files.get(fileLedgerKey(row));
                const modified = file?.providerModifiedAt?.getTime();
                if (
                  !file ||
                  (requestedAccountIds &&
                    !requestedAccountIds.has(file.emailAccountId)) ||
                  (modified !== undefined &&
                    ((from && modified < from.getTime()) ||
                      (to && modified > to.getTime())))
                ) {
                  dropped = true;
                  continue;
                }
              }
              kept.push(row);
            }
            cursor = result.next_cursor ?? undefined;
          } while (
            cursor &&
            kept.length < INDEX_MAX_ROWS &&
            Date.now() < deadlineAt &&
            !controller.signal.aborted
          );
        } catch (error) {
          failed = true;
          logCode(error);
        }

        const page = kept.slice(0, cap);
        const ctx: EngineRowContext = {
          accounts,
          calendars,
          files,
          person,
          phrase,
          queryWords,
          personWords,
        };
        const groupEntries = page.flatMap((row) => {
          const line = lineForSource(row.source);
          return line ? line.toEntries([row], ctx) : [];
        });
        entries.push(...groupEntries);
        // Every page was read: the count is exactly what is shown and kept.
        const exhausted = !cursor && !failed;
        // One meeting held in two accounts is one row on screen, so the event
        // group counts and caps meetings, not the copies each account returned.
        const meetings = (rows: EngineSearchRow[]) =>
          new Set(rows.map((row) => row.item_id)).size;
        const shown = group === "event" ? meetings(page) : groupEntries.length;
        const keptCount = group === "event" ? meetings(kept) : kept.length;
        const capped =
          group === "event" ? keptCount > shown : kept.length > page.length;
        indexGroups.push({
          kind: group,
          shown,
          total: exhausted
            ? keptCount
            : dropped ||
                engineTotal === null ||
                requestedAccountIds ||
                personWords.length > 0
              ? null
              : engineTotal,
          more: exhausted
            ? capped
            : Boolean(cursor) ||
              dropped ||
              (engineTotal !== null && engineTotal > page.length),
        });
      }),
    );
  } catch (error) {
    failed = true;
    logCode(error);
  } finally {
    clearTimeout(timer);
    parentSignal?.removeEventListener("abort", onParentAbort);
  }

  if (parentSignal?.aborted) throw parentSignal.reason;
  if (failed && entries.length === 0) return off;
  // The notice never holds the answer back for more than a moment.
  const freshness = await Promise.race([
    indexFreshness(userId).catch(() => undefined),
    new Promise<undefined>((resolve) =>
      setTimeout(resolve, FRESHNESS_WAIT_MS, undefined),
    ),
  ]);
  return {
    status: {
      ...baseStatus,
      state: "ok",
      count: entries.length,
      hasMore: indexGroups.some((g) => g.more),
      indexGroups,
      freshness,
    },
    entries,
  };
}

// Each word may match a different entry in the engine's answer; a person is
// one entry that has all the words.
function oneEntryHasWords(row: Pick<EngineItem, "people">, words: string[]) {
  return (row.people ?? []).some((entry) => {
    const text = searchFold(
      [entry.name, entry.address, entry.handle].filter(Boolean).join(" "),
    );
    return words.every((w) => text.includes(w));
  });
}

function isDriveRow(row: { kind: string; source: string }) {
  return (
    row.kind === "file" &&
    (FILE_SOURCES as readonly string[]).includes(row.source)
  );
}

// The person's own ledger rows for drive files the index found, scoped by user.
export async function loadLedgerFiles(userId: string, rows: EngineSearchRow[]) {
  const wanted = rows.filter(isDriveRow);
  const files = new Map<string, StorageFile>();
  if (wanted.length === 0) return files;
  const found = await prisma.storageFile.findMany({
    where: {
      deletedAt: null,
      emailAccount: { userId },
      OR: wanted.map((row) => ({
        connectionKey: fileConnectionKey(row.source, row.source_row_id),
        fileId: row.item_id,
      })),
    },
  });
  for (const file of found)
    files.set(`${file.connectionKey}:${file.fileId}`, file);
  return files;
}

// Bounds one engine call by the index deadline even if the call ignores the
// signal, so a silent engine cannot hold the search past 3 seconds.
function raceIndexDeadline<T>(
  promise: Promise<T>,
  deadlineAt: number,
  signal: AbortSignal,
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new DOMException("Index timed out", "TimeoutError")),
      Math.max(0, deadlineAt - Date.now()),
    );
    const onAbort = () =>
      reject(signal.reason ?? new DOMException("Index aborted", "AbortError"));
    const settle = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
    };
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        settle();
        resolve(value);
      },
      (error) => {
        settle();
        reject(error);
      },
    );
  });
}

// Whole conversation: the engine alone is asked by thread key, across the
// person's own mailboxes. A failure propagates so the screen shows the existing
// "The answer broke off. Search again".
async function searchConversation(
  userId: string,
  thread: string,
  signal: AbortSignal | undefined,
  logger: Logger,
  limit?: number,
): Promise<SearchEverythingResult> {
  const rows: EngineSearchRow[] = [];
  let cursor: string | undefined;
  let hasMore = false;
  const connMap = new Map<string, string>();
  const controller = new AbortController();
  const deadlineAt = Date.now() + CONVERSATION_BUDGET_MS;
  const onParentAbort = () => controller.abort(signal?.reason);
  signal?.addEventListener("abort", onParentAbort, { once: true });
  const timer = setTimeout(
    () => controller.abort(new DOMException("Timed out", "TimeoutError")),
    CONVERSATION_BUDGET_MS,
  );
  for (let page = 0; page < CONVERSATION_MAX_PAGES; page++) {
    let result: Awaited<ReturnType<typeof searchEngine>>;
    try {
      result = await raceIndexDeadline(
        searchEngine(
          userId,
          {
            filters: {
              thread,
              kinds: ["email"],
              source: sourcesForKind("email"),
            },
            limit: INDEX_PAGE_LIMIT,
            ...(cursor ? { cursor } : {}),
          },
          { signal: controller.signal },
        ),
        deadlineAt,
        controller.signal,
      );
    } catch (error) {
      // Pages already read are shown; only a silent first page is a failure.
      if (page === 0 || signal?.aborted) throw error;
      hasMore = true;
      break;
    }
    for (const c of result.connections) connMap.set(c.id, c.sourceRowId);
    for (const item of result.items) {
      const sourceRowId = connMap.get(item.connection_id);
      if (sourceRowId) rows.push({ ...item, source_row_id: sourceRowId });
    }
    cursor = result.next_cursor ?? undefined;
    hasMore = Boolean(cursor);
    if (!cursor) break;
  }
  clearTimeout(timer);
  signal?.removeEventListener("abort", onParentAbort);
  const accountRows = await prisma.emailAccount.findMany({
    where: { userId },
    select: { id: true, email: true },
  });
  const accounts = new Map(accountRows.map((row) => [row.id, row.email]));
  const ctx: EngineRowContext = { accounts, queryWords: [], personWords: [] };
  const arrived = rows.flatMap((row) => {
    const line = lineForSource(row.source);
    return line ? line.toEntries([row], ctx) : [];
  });
  const byKey = new Map<string, IndexedSearchEntry[]>();
  recordArrivedEntries(byKey, arrived, 0, false, ctx);
  const entries = [...byKey.values()].flat();
  const sorted = sortEntriesNewestFirst(entries).map((entry) => entry.item);
  const items = limit ? sorted.slice(0, limit) : sorted;
  if (items.length < sorted.length) hasMore = true;
  logger.trace("Conversation search", { count: items.length });
  return {
    items,
    sources: [
      {
        id: "index",
        kind: "index",
        label: "Index",
        state: "ok",
        count: items.length,
        hasMore,
      },
    ],
    totals: {
      totalItems: items.length,
      sourcesTotal: 1,
      sourcesDone: 1,
      sourcesOk: 1,
      hasMore,
    },
  };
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
      throw new SearchValidationError(`Invalid date for ${field}.`);
    }
    return value;
  }
  const trimmed = value.trim();
  if (!trimmed) return;
  if (!isFullSearchDate(trimmed)) {
    throw new SearchValidationError(
      `"${value}" is not a full day or full time for ${field}.`,
    );
  }
  let normalized = trimmed;
  if (DATE_ONLY_ISO_PATTERN.test(trimmed)) {
    normalized =
      field === "to" ? `${trimmed}T23:59:59.999Z` : `${trimmed}T00:00:00.000Z`;
  }
  const parsed = new Date(normalized);
  if (Number.isNaN(parsed.getTime())) {
    throw new SearchValidationError(
      `"${value}" is not a valid ISO 8601 date for ${field}.`,
    );
  }
  return parsed;
}

function normalizeSources(sources?: SearchSourceKind[]): SearchSourceKind[] {
  const asked =
    sources === undefined ? [...ALL_SOURCES] : [...new Set(sources)];
  // The index is never a caller-requested source; it joins on its own. Events
  // live only in the index, so without it they are not asked for at all.
  const engineOn = Boolean(getEngineConfig());
  return asked.filter(
    (source) => source !== "index" && (source !== "events" || engineOn),
  );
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
  connectionId,
  emailAccountId,
  label,
  hit,
}: {
  connectionId: string;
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

  const chatConnectionId = hit.connectionId || connectionId;
  return {
    dedupeKey: hit.providerMessageId
      ? `chat:${chatConnectionId}:${hit.providerMessageId}`
      : `chat:${chatConnectionId}:${hit.id}`,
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

  // A later copy only replaces "Found inside" with the engine's reason, and
  // adds the conversation button when the first row had none.
  const why =
    existing.why && existing.why.kind !== "inside"
      ? existing.why
      : (duplicate.why ?? existing.why);
  const conversation = existing.conversation ?? duplicate.conversation;

  return {
    ...existing,
    accounts,
    open,
    why,
    conversation,
    // An index row has no snippet; keep the live one for the answer's text.
    snippet: existing.snippet || duplicate.snippet,
  };
}

function canMergeItems(existing: SearchItem, incoming: SearchItem): boolean {
  if (existing.open.kind === "email" && incoming.open.kind === "email") {
    const incomingAccountId = incoming.open.emailAccountId;
    const inMailbox = existing.open.locations.find(
      (loc) => loc.emailAccountId === incomingAccountId,
    );
    // Different mailboxes merge as today; one mailbox merges only when the
    // provider's own message id there is the same — one mail found twice.
    return !inMailbox || inMailbox.messageId === incoming.open.messageId;
  }
  return true;
}

function recordArrivedEntries(
  mergedByKey: Map<string, IndexedSearchEntry[]>,
  entries: SourceExecutionResult["entries"],
  arrivalOrder: number,
  engineOn: boolean,
  whyCtx: EngineRowContext,
): { added: SearchItem[]; merged: SearchItemMerge[] } {
  const added: SearchItem[] = [];
  const merged: SearchItemMerge[] = [];

  entries.forEach((entry, itemOrder) => {
    const bucket = mergedByKey.get(entry.dedupeKey);
    const existing = bucket?.find((candidate) =>
      canMergeItems(candidate.item, entry.item),
    );
    if (!existing) {
      const item =
        engineOn && !entry.item.why
          ? { ...entry.item, why: whyForLiveRow(entry.item, whyCtx) }
          : entry.item;
      const nextEntry: IndexedSearchEntry = {
        dedupeKey: entry.dedupeKey,
        item,
        timestampMs: entry.timestampMs,
        arrivalOrder,
        itemOrder,
      };
      if (bucket) {
        bucket.push(nextEntry);
      } else {
        mergedByKey.set(entry.dedupeKey, [nextEntry]);
      }
      added.push(item);
      return;
    }

    const updated = mergeDuplicateItem(existing.item, entry.item);
    const changed =
      updated.accounts.length !== existing.item.accounts.length ||
      updated.why !== existing.item.why ||
      updated.conversation !== existing.item.conversation ||
      updated.snippet !== existing.item.snippet ||
      (updated.open.kind === "email" &&
        existing.item.open.kind === "email" &&
        updated.open.locations.length !== existing.item.open.locations.length);
    existing.item = updated;
    if (changed) {
      merged.push({
        id: updated.id,
        kind: updated.kind,
        accounts: updated.accounts,
        open: updated.open,
        why: updated.why,
        conversation: updated.conversation,
        snippet: updated.snippet,
      });
    }
  });

  return { added, merged };
}

function finalizeMergedEntries(
  mergedByKey: Map<string, IndexedSearchEntry[]>,
): SearchItem[] {
  return [...mergedByKey.values()]
    .flat()
    .sort((a, b) => {
      if (b.timestampMs !== a.timestampMs) return b.timestampMs - a.timestampMs;
      if (a.arrivalOrder !== b.arrivalOrder) {
        return a.arrivalOrder - b.arrivalOrder;
      }
      return a.itemOrder - b.itemOrder;
    })
    .map((entry) => entry.item);
}

type SourceBaseStatus = Omit<
  SearchSourceStatus,
  "state" | "count" | "hasMore" | "retryAt" | "retryAfterSeconds"
>;

function remainingTimeoutMs(deadlineAt: number): number {
  return Math.max(0, deadlineAt - Date.now());
}

function sortChatStatuses(
  statuses: SearchSourceStatus[],
  accounts?: LinkedAccount[],
): SearchSourceStatus[] {
  if (statuses.length <= 1) return statuses;
  const accountOrder = accounts
    ? new Map(accounts.map((account, index) => [account.id, index]))
    : undefined;
  return [...statuses].sort((a, b) => {
    if (accountOrder) {
      const aIndex = a.emailAccountId
        ? (accountOrder.get(a.emailAccountId) ?? Number.MAX_SAFE_INTEGER)
        : Number.MAX_SAFE_INTEGER;
      const bIndex = b.emailAccountId
        ? (accountOrder.get(b.emailAccountId) ?? Number.MAX_SAFE_INTEGER)
        : Number.MAX_SAFE_INTEGER;
      if (aIndex !== bIndex) return aIndex - bIndex;
    }
    return (a.provider ?? "").localeCompare(b.provider ?? "");
  });
}

function awaitWithBudget<T>(
  promise: Promise<T>,
  deadlineAt: number,
  signal?: AbortSignal,
): Promise<TimedOutcome<T>> {
  if (signal?.aborted) {
    return Promise.reject(signal.reason);
  }

  return new Promise<TimedOutcome<T>>((resolve, reject) => {
    let settled = false;

    const cleanup = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    };

    const onAbort = () => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(signal?.reason);
    };

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve({ kind: "timeout" });
    }, remainingTimeoutMs(deadlineAt));

    signal?.addEventListener("abort", onAbort, { once: true });

    promise.then(
      (value) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve({ kind: "ok", value });
      },
      (error) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(error);
      },
    );
  });
}

function withSourceTimeout(
  baseStatus: SourceBaseStatus,
  operation: (signal: AbortSignal) => Promise<SourceExecutionResult>,
  logger: Logger,
  timeoutMs: number,
  parentSignal?: AbortSignal,
): Promise<SourceExecutionResult> {
  if (parentSignal?.aborted) {
    return Promise.reject(parentSignal.reason);
  }

  return new Promise<SourceExecutionResult>((resolve, reject) => {
    const controller = new AbortController();
    let settled = false;

    const cleanup = () => {
      clearTimeout(timer);
      parentSignal?.removeEventListener("abort", onParentAbort);
    };

    const onParentAbort = () => {
      controller.abort(parentSignal?.reason);
      if (settled) return;
      settled = true;
      cleanup();
      reject(parentSignal?.reason);
    };

    const timer = setTimeout(() => {
      controller.abort(new DOMException("Source timed out", "TimeoutError"));
      if (settled) return;
      settled = true;
      cleanup();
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
    }, timeoutMs);

    parentSignal?.addEventListener("abort", onParentAbort, { once: true });

    operation(controller.signal)
      .then((result) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(result);
      })
      .catch((error) => {
        if (settled) return;
        settled = true;
        cleanup();
        if (parentSignal?.aborted) {
          reject(parentSignal.reason);
          return;
        }
        if (controller.signal.aborted) {
          resolve({
            status: {
              ...baseStatus,
              state: "slow",
              count: 0,
              hasMore: false,
            },
            entries: [],
          });
          return;
        }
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
  if (error instanceof MailboxBusyError) {
    return {
      state: "busy",
      retryAt: new Date(
        Date.now() + error.retryAfterSeconds * 1000,
      ).toISOString(),
      retryAfterSeconds: error.retryAfterSeconds,
    };
  }

  if (error instanceof ImapConnectionError) {
    if (error.kind === "password_refused" || error.kind === "imap_disabled") {
      return { state: "link_expired" };
    }
    if (error.kind === "throttled") {
      return {
        state: "busy",
        retryAt: new Date(
          Date.now() + DEFAULT_BUSY_RETRY_SECONDS * 1000,
        ).toISOString(),
        retryAfterSeconds: DEFAULT_BUSY_RETRY_SECONDS,
      };
    }
  }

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

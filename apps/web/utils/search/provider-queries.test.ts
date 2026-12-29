import { Client } from "@microsoft/microsoft-graph-client";
import type { gmail_v1 } from "@googleapis/gmail";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createTestLogger } from "@/__tests__/helpers";
import { GmailProvider } from "@/utils/email/google";
import { OutlookProvider } from "@/utils/email/microsoft";
import * as gmailMessageModule from "@/utils/gmail/message";
import type { OutlookClient } from "@/utils/outlook/client";
import {
  getFolderIds,
  MESSAGE_LIST_SELECT_FIELDS,
  queryBatchMessages,
} from "@/utils/outlook/message";

vi.mock("server-only", () => ({}));
vi.mock("@/utils/email/provider", () => ({
  createEmailProvider: vi.fn(),
}));
vi.mock("@/utils/mcp/account-selection", () => ({
  listMcpEmailAccounts: vi.fn(),
  resolveMcpEmailAccount: vi.fn(),
}));
vi.mock("@/utils/outlook/oauth", () => ({
  isMicrosoftEmulationEnabled: vi.fn(() => true),
}));

import { createEmailProvider } from "@/utils/email/provider";
import {
  listMcpEmailAccounts,
  resolveMcpEmailAccount,
} from "@/utils/mcp/account-selection";
import { searchEverything } from "./search-everything";

const logger = createTestLogger();

const gmailAccount = {
  id: "acc_gmail",
  email: "work@gmail.example",
  name: "Work Gmail",
  provider: "google",
};

const outlookAccount = {
  id: "acc_outlook",
  email: "home@outlook.example",
  name: "Home Outlook",
  provider: "microsoft",
};

const FROM_DATE = "2026-03-01T00:00:00.000Z";
const TO_DATE = "2026-03-15T12:00:00.000Z";
const FROM_EPOCH = Math.floor(Date.parse(FROM_DATE) / 1000);
const TO_EPOCH = Math.floor(Date.parse(TO_DATE) / 1000);

describe("structured provider queries for searchEverything", () => {
  let gmailList: ReturnType<typeof vi.fn>;
  let outlookRequest: ReturnType<typeof createMockGraphRequest>;
  let outlookApi: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    vi.clearAllMocks();
    gmailList = vi.fn().mockResolvedValue({ data: { messages: [] } });
    outlookRequest = createMockGraphRequest();
    outlookApi = vi.fn().mockReturnValue(outlookRequest);

    const gmailProvider = new GmailProvider(
      {
        users: { messages: { list: gmailList } },
      } as unknown as gmail_v1.Gmail,
      logger,
      gmailAccount.id,
    );
    const outlookProvider = new OutlookProvider(
      createMockOutlookClient(outlookApi),
      logger,
    );

    vi.mocked(listMcpEmailAccounts).mockResolvedValue([
      gmailAccount,
      outlookAccount,
    ]);
    vi.mocked(resolveMcpEmailAccount).mockImplementation(
      async ({ emailAccountId }) =>
        emailAccountId === gmailAccount.id ? gmailAccount : outlookAccount,
    );
    vi.mocked(createEmailProvider).mockImplementation(
      async ({ emailAccountId }) =>
        emailAccountId === gmailAccount.id ? gmailProvider : outlookProvider,
    );
  });

  const cases: Array<{
    name: string;
    input: {
      text?: string;
      person?: string;
      from?: string;
      to?: string;
    };
    expectedGmailQuery: string;
    expectedOutlookExpression: string;
  }> = [
    {
      name: "from:x operator in text",
      input: { text: "from:x" },
      expectedGmailQuery: '"from:x" -in:drafts -in:spam -in:trash',
      expectedOutlookExpression: '"from:x"',
    },
    {
      name: "-word operator in text",
      input: { text: "-word" },
      expectedGmailQuery: '"-word" -in:drafts -in:spam -in:trash',
      expectedOutlookExpression: '"-word"',
    },
    {
      name: "OR operator in text",
      input: { text: "OR" },
      expectedGmailQuery: '"OR" -in:drafts -in:spam -in:trash',
      expectedOutlookExpression: '"OR"',
    },
    {
      name: "unclosed quote in text",
      input: { text: '"harbor lease' },
      expectedGmailQuery: '"harbor" "lease" -in:drafts -in:spam -in:trash',
      expectedOutlookExpression: '"harbor" AND "lease"',
    },
    {
      name: "harbor lease (two quoted words, not one phrase)",
      input: { text: "harbor lease" },
      expectedGmailQuery: '"harbor" "lease" -in:drafts -in:spam -in:trash',
      expectedOutlookExpression: '"harbor" AND "lease"',
    },
    {
      name: '"harbor lease" (one phrase)',
      input: { text: '"harbor lease"' },
      expectedGmailQuery: '"harbor lease" -in:drafts -in:spam -in:trash',
      expectedOutlookExpression: '"harbor lease"',
    },
    {
      name: "person only",
      input: { person: "alice@example.com" },
      expectedGmailQuery:
        '{from:"alice@example.com" to:"alice@example.com" cc:"alice@example.com"} -in:drafts -in:spam -in:trash',
      expectedOutlookExpression: 'participants:"alice@example.com"',
    },
    {
      name: "dates only",
      input: { from: FROM_DATE, to: TO_DATE },
      expectedGmailQuery: `after:${FROM_EPOCH} before:${TO_EPOCH + 1} -in:drafts -in:spam -in:trash`,
      expectedOutlookExpression: "received>=2026-03-01 AND received<2026-03-16",
    },
    {
      name: "blank text plus a person",
      input: { text: "   \t  ", person: "alice@example.com" },
      expectedGmailQuery:
        '{from:"alice@example.com" to:"alice@example.com" cc:"alice@example.com"} -in:drafts -in:spam -in:trash',
      expectedOutlookExpression: 'participants:"alice@example.com"',
    },
    {
      name: "person plus text plus dates",
      input: {
        text: "harbor lease",
        person: "alice@example.com",
        from: FROM_DATE,
        to: TO_DATE,
      },
      expectedGmailQuery: `"harbor" "lease" {from:"alice@example.com" to:"alice@example.com" cc:"alice@example.com"} after:${FROM_EPOCH} before:${TO_EPOCH + 1} -in:drafts -in:spam -in:trash`,
      expectedOutlookExpression:
        '"harbor" AND "lease" AND participants:"alice@example.com" AND received>=2026-03-01 AND received<2026-03-16',
    },
  ];

  it.each(
    cases,
  )("sends exact Gmail list query and Outlook search (not filter) for $name", async ({
    input,
    expectedGmailQuery,
    expectedOutlookExpression,
  }) => {
    await searchEverything({
      userId: "user_1",
      ...input,
      sources: ["mail"],
      logger,
    });

    expect(gmailList).toHaveBeenCalledTimes(1);
    expect(gmailList.mock.calls[0]?.[0]).toMatchObject({
      userId: "me",
      q: expectedGmailQuery,
    });

    expect(outlookRequest.search).toHaveBeenCalledTimes(1);
    expect(outlookRequest.filter).not.toHaveBeenCalled();
    expect(outlookRequest.orderby).not.toHaveBeenCalled();

    const encodedSearch = outlookRequest.search.mock.calls[0]?.[0] as string;
    const graph = Client.init({
      authProvider: (done) => done(null, "unused"),
    });
    const url = new URL(
      (
        graph.api("/me/messages").search(encodedSearch) as unknown as {
          buildFullUrl(): string;
        }
      ).buildFullUrl(),
    );
    expect(url.searchParams.get("$search")).toBe(
      JSON.stringify(expectedOutlookExpression),
    );
  });

  it("asks Gmail's batch and Graph for metadata only while keeping the list query", async () => {
    gmailList.mockResolvedValue({
      data: {
        messages: [
          { id: "m1", threadId: "t1" },
          { id: "m2", threadId: "t2" },
        ],
      },
    });
    const gmailProvider = new GmailProvider(
      {
        users: { messages: { list: gmailList } },
        context: {
          _options: { auth: { credentials: { access_token: "access-token" } } },
        },
      } as unknown as gmail_v1.Gmail,
      logger,
      gmailAccount.id,
    );
    vi.mocked(createEmailProvider).mockImplementation(
      async ({ emailAccountId }) =>
        emailAccountId === gmailAccount.id
          ? gmailProvider
          : new OutlookProvider(createMockOutlookClient(outlookApi), logger),
    );
    const parsed = (id: string, threadId: string) => ({
      id,
      threadId,
      snippet: "Harbor lease",
      historyId: "",
      inline: [],
      subject: "Harbor lease",
      date: "2026-03-10T10:00:00.000Z",
      internalDate: String(Date.parse("2026-03-10T10:00:00.000Z")),
      labelIds: ["INBOX"],
      headers: {
        from: "Alice <alice@example.com>",
        to: "work@gmail.example",
        subject: "Harbor lease",
        date: "2026-03-10T10:00:00.000Z",
        "message-id": `<${id}@example.com>`,
      },
      textPlain: "",
      textHtml: "",
    });
    const batch = vi
      .spyOn(gmailMessageModule, "getMessagesBatch")
      .mockResolvedValue([parsed("m1", "t1"), parsed("m2", "t2")] as never);

    try {
      const result = await searchEverything({
        userId: "user_1",
        text: "harbor lease",
        sources: ["mail"],
        logger,
      });

      expect(gmailList.mock.calls[0]?.[0]).toMatchObject({
        userId: "me",
        q: '"harbor" "lease" -in:drafts -in:spam -in:trash',
      });
      expect(batch).toHaveBeenCalledWith(
        expect.objectContaining({
          messageIds: ["m1", "m2"],
          format: "metadata",
        }),
      );
      expect(outlookRequest.select).toHaveBeenCalledWith(
        MESSAGE_LIST_SELECT_FIELDS,
      );
      expect(result.sources.map((source) => source.state)).toEqual([
        "ok",
        "ok",
      ]);
      expect(result.items).toHaveLength(2);
    } finally {
      batch.mockRestore();
    }
  });

  it("keeps person as one literal in Gmail while preserving Outlook escaping", async () => {
    await searchEverything({
      userId: "user_1",
      person: 'O"Connor\\Jr',
      sources: ["mail"],
      logger,
    });

    expect(gmailList.mock.calls[0]?.[0]).toMatchObject({
      q: '{from:"O Connor Jr" to:"O Connor Jr" cc:"O Connor Jr"} -in:drafts -in:spam -in:trash',
    });

    const encodedSearch = outlookRequest.search.mock.calls[0]?.[0] as string;
    expect(decodeURIComponent(encodedSearch)).toBe(
      JSON.stringify('participants:"O\\"Connor\\\\Jr"'),
    );
  });

  it('keeps person x" OR "harbor as one quoted value with no other quotes in Gmail', async () => {
    await searchEverything({
      userId: "user_1",
      person: 'x" OR "harbor',
      sources: ["mail"],
      logger,
    });

    const query = gmailList.mock.calls[0]?.[0]?.q as string;
    expect(query).toBe(
      '{from:"x OR harbor" to:"x OR harbor" cc:"x OR harbor"} -in:drafts -in:spam -in:trash',
    );
    // Exactly one quoted pair per field (from, to, cc), with no extra quotes or backslashes inside.
    expect(query.match(/"/g)).toHaveLength(6);
    expect(query).not.toContain("\\");

    const encodedSearch = outlookRequest.search.mock.calls[0]?.[0] as string;
    expect(decodeURIComponent(encodedSearch)).toBe(
      JSON.stringify('participants:"x\\" OR \\"harbor"'),
    );
  });

  it("treats a Gmail person made only of quotes and backslashes as not given", async () => {
    await searchEverything({
      userId: "user_1",
      text: "harbor",
      person: ' "" \\\\ " ',
      sources: ["mail"],
      logger,
    });

    expect(gmailList.mock.calls[0]?.[0]).toMatchObject({
      q: '"harbor" -in:drafts -in:spam -in:trash',
    });

    const encodedSearch = outlookRequest.search.mock.calls[0]?.[0] as string;
    expect(decodeURIComponent(encodedSearch)).toBe(
      JSON.stringify('"harbor" AND participants:"\\"\\" \\\\\\\\ \\""'),
    );
  });

  it("asks neither Gmail nor Outlook when nothing is given", async () => {
    const result = await searchEverything({
      userId: "user_1",
      sources: ["mail"],
      logger,
    });

    expect(result.items).toEqual([]);
    expect(gmailList).not.toHaveBeenCalled();
    expect(outlookApi).not.toHaveBeenCalled();
  });

  it("keeps blank text plus person on Outlook's $search path even when mailboxSearch.text is present", async () => {
    const request = createMockGraphRequest();
    await queryBatchMessages(
      createMockOutlookClient(vi.fn().mockReturnValue(request)),
      {
        mailboxSearch: {
          mailbox: "all",
          text: { kind: "text", field: "any", value: "   ", match: "term" },
          person: "alice@example.com",
        },
      },
      logger,
    );

    expect(request.search).toHaveBeenCalledWith(
      encodeURIComponent(JSON.stringify('participants:"alice@example.com"')),
    );
    expect(request.filter).not.toHaveBeenCalled();
  });

  it("checks the exact after/before timestamp range on Outlook search results", async () => {
    const request = createMockGraphRequest();
    request.get.mockResolvedValue({
      value: [
        {
          id: "before-range",
          receivedDateTime: "2026-03-01T08:59:59.000Z",
        },
        {
          id: "inside-range",
          receivedDateTime: "2026-03-15T11:30:00.000Z",
        },
        {
          id: "after-range",
          receivedDateTime: "2026-03-15T12:00:01.000Z",
        },
      ],
    });

    const result = await queryBatchMessages(
      createMockOutlookClient(vi.fn().mockReturnValue(request)),
      {
        mailboxSearch: {
          mailbox: "all",
          after: new Date("2026-03-01T09:00:00.000Z"),
          before: new Date("2026-03-15T12:00:00.000Z"),
        },
      },
      logger,
    );

    expect(request.search).toHaveBeenCalledWith(
      encodeURIComponent(
        JSON.stringify("received>=2026-03-01 AND received<2026-03-16"),
      ),
    );
    expect(request.filter).not.toHaveBeenCalled();
    expect(result.messages.map((message) => message.id)).toEqual([
      "inside-range",
    ]);
  });

  it("leaves Gmail and Outlook queries unchanged when new fields are omitted", async () => {
    const list = vi.fn().mockResolvedValue({ data: { messages: [] } });
    const gmail = new GmailProvider(
      { users: { messages: { list } } } as unknown as gmail_v1.Gmail,
      logger,
    );
    await gmail.searchMessages({
      query: "",
      mailboxSearch: {
        mailbox: "inbox",
        text: { kind: "text", field: "any", value: "harbor", match: "term" },
      },
    });
    expect(list.mock.calls[0]?.[0]).toMatchObject({
      q: '"harbor" in:inbox',
    });

    const request = createMockGraphRequest();
    await queryBatchMessages(
      createMockOutlookClient(vi.fn().mockReturnValue(request)),
      {
        mailboxSearch: {
          mailbox: "all",
          text: { kind: "text", field: "any", value: "harbor", match: "term" },
        },
      },
      logger,
    );
    expect(request.search).toHaveBeenCalledWith(
      encodeURIComponent(JSON.stringify('"harbor"')),
    );
  });

  it("does not retry Gmail or Outlook 429 responses within searchEverything and reports busy with a retry time", async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date("2026-03-15T10:00:00.000Z"));
      gmailList.mockRejectedValue(
        Object.assign(new Error("User-rate limit exceeded"), {
          code: 429,
          response: {
            status: 429,
            headers: { "retry-after": "2" },
          },
        }),
      );
      outlookRequest.get.mockRejectedValue(
        Object.assign(new Error("TooManyRequests"), {
          statusCode: 429,
          code: "TooManyRequests",
          headers: { "retry-after": "3" },
        }),
      );

      const result = await searchEverything({
        userId: "user_1",
        text: "harbor",
        sources: ["mail"],
        logger,
      });

      expect(gmailList).toHaveBeenCalledTimes(1);
      expect(outlookRequest.get).toHaveBeenCalledTimes(1);
      expect(result.sources).toEqual([
        expect.objectContaining({
          id: "mail:acc_gmail",
          state: "busy",
          retryAfterSeconds: 2,
          retryAt: "2026-03-15T10:00:02.000Z",
        }),
        expect.objectContaining({
          id: "mail:acc_outlook",
          state: "busy",
          retryAfterSeconds: 3,
          retryAt: "2026-03-15T10:00:03.000Z",
        }),
      ]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("marks an Outlook mailbox busy with no items when the junk folder lookup gets 429", async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date("2026-03-15T10:00:00.000Z"));
      const rateLimitError = Object.assign(new Error("TooManyRequests"), {
        statusCode: 429,
        code: "TooManyRequests",
        headers: { "retry-after": "12" },
      });
      const messagesGet = vi.fn().mockResolvedValue({
        value: [
          {
            id: "junk-1",
            subject: "Harbor spam",
            parentFolderId: "AAMkOpaqueFolder001",
            receivedDateTime: "2026-03-15T09:00:00.000Z",
          },
        ],
      });
      const uncachedClient = createUncachedOutlookClient({
        folderErrors: { junkemail: rateLimitError },
        messagesGet,
      });

      vi.mocked(listMcpEmailAccounts).mockResolvedValue([outlookAccount]);
      vi.mocked(resolveMcpEmailAccount).mockResolvedValue(outlookAccount);
      vi.mocked(createEmailProvider).mockResolvedValue(
        new OutlookProvider(uncachedClient, logger),
      );

      const result = await searchEverything({
        userId: "user_1",
        text: "harbor",
        sources: ["mail"],
        logger,
      });

      expect(result.items).toEqual([]);
      expect(result.sources).toEqual([
        expect.objectContaining({
          id: "mail:acc_outlook",
          state: "busy",
          count: 0,
          hasMore: false,
          retryAfterSeconds: 12,
          retryAt: "2026-03-15T10:00:12.000Z",
        }),
      ]);
      expect(messagesGet).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("marks an Outlook mailbox as error with no items when deleted folder lookup fails with a non-429 error", async () => {
    const folderError = Object.assign(new Error("Folder unavailable"), {
      statusCode: 404,
    });
    const messagesGet = vi.fn().mockResolvedValue({
      value: [
        {
          id: "trash-1",
          subject: "Deleted harbor",
          parentFolderId: "AAMkOpaqueFolder002",
          receivedDateTime: "2026-03-15T09:00:00.000Z",
        },
      ],
    });
    const uncachedClient = createUncachedOutlookClient({
      folderErrors: { deleteditems: folderError },
      messagesGet,
    });

    vi.mocked(listMcpEmailAccounts).mockResolvedValue([outlookAccount]);
    vi.mocked(resolveMcpEmailAccount).mockResolvedValue(outlookAccount);
    vi.mocked(createEmailProvider).mockResolvedValue(
      new OutlookProvider(uncachedClient, logger),
    );

    const result = await searchEverything({
      userId: "user_1",
      text: "harbor",
      sources: ["mail"],
      logger,
    });

    expect(result.items).toEqual([]);
    expect(result.sources).toEqual([
      expect.objectContaining({
        id: "mail:acc_outlook",
        state: "error",
        count: 0,
        hasMore: false,
      }),
    ]);
    expect(messagesGet).not.toHaveBeenCalled();
  });

  it("keeps getFolderIds result and non-search callers unchanged while notifying onFolderError", async () => {
    const rateLimitError = Object.assign(new Error("TooManyRequests"), {
      statusCode: 429,
      code: "TooManyRequests",
    });
    const onFolderError = vi.fn();
    const clientForDirect = createUncachedOutlookClient({
      folderErrors: { junkemail: rateLimitError },
    });

    const folderIds = await getFolderIds(clientForDirect, logger, {
      retryRateLimits: false,
      onFolderError,
    });

    expect(folderIds.junkemail).toBeUndefined();
    expect(folderIds.inbox).toBe("inbox-id");
    expect(onFolderError).toHaveBeenCalledWith("junkemail", rateLimitError);

    // Other callers that omit onFolderError keep the previous behaviour.
    const clientForOtherCaller = createUncachedOutlookClient({
      folderErrors: { junkemail: rateLimitError },
      messagesGet: vi.fn().mockResolvedValue({
        value: [{ id: "m1", subject: "Harbor", parentFolderId: "inbox-id" }],
      }),
    });
    const otherResult = await queryBatchMessages(
      clientForOtherCaller,
      { searchQuery: "harbor", retryRateLimits: false },
      logger,
    );
    expect(otherResult.messages.map((m) => m.id)).toEqual(["m1"]);
  });
});

function createUncachedOutlookClient({
  folderErrors = {},
  messagesGet = vi.fn().mockResolvedValue({ value: [] }),
}: {
  folderErrors?: Record<string, Error>;
  messagesGet?: ReturnType<typeof createMockGraphRequest>["get"];
}): OutlookClient {
  let folderCache: Record<string, string> | undefined;
  const api = vi.fn((path: string) => {
    const folderMatch = path.match(/^\/me\/mailFolders\/([^/]+)$/);
    if (folderMatch) {
      const folderName = folderMatch[1]!;
      const req = {
        select: vi.fn(),
        options: vi.fn(),
        get: vi.fn(async () => {
          if (folderErrors[folderName]) throw folderErrors[folderName];
          return { id: `${folderName}-id` };
        }),
      };
      req.select.mockReturnValue(req);
      req.options.mockReturnValue(req);
      return req;
    }
    const req = createMockGraphRequest();
    req.get = messagesGet;
    return req;
  });

  return {
    getClient: () => ({ api }),
    getFolderIdCache: () => folderCache,
    setFolderIdCache: (ids: Record<string, string>) => {
      folderCache = ids;
    },
    getCategoryMapCache: () => new Map(),
    setCategoryMapCache: vi.fn(),
    getAccessToken: () => "test-token",
  } as unknown as OutlookClient;
}

function createMockGraphRequest() {
  const request = {
    select: vi.fn(),
    expand: vi.fn(),
    top: vi.fn(),
    search: vi.fn(),
    filter: vi.fn(),
    orderby: vi.fn(),
    options: vi.fn(),
    get: vi.fn().mockResolvedValue({ value: [] }),
    post: vi.fn().mockResolvedValue({ value: [] }),
  };
  request.select.mockReturnValue(request);
  request.expand.mockReturnValue(request);
  request.top.mockReturnValue(request);
  request.search.mockReturnValue(request);
  request.filter.mockReturnValue(request);
  request.orderby.mockReturnValue(request);
  request.options.mockReturnValue(request);
  return request;
}

function createMockOutlookClient(api: ReturnType<typeof vi.fn>): OutlookClient {
  return {
    getClient: () => ({ api }),
    getFolderIdCache: () => ({
      inbox: "inbox-id",
      sentitems: "sent-id",
      drafts: "drafts-id",
      archive: "archive-id",
      junkemail: "spam-id",
      deleteditems: "trash-id",
    }),
    setFolderIdCache: vi.fn(),
    getCategoryMapCache: () => new Map(),
    setCategoryMapCache: vi.fn(),
    getAccessToken: () => "test-token",
  } as unknown as OutlookClient;
}

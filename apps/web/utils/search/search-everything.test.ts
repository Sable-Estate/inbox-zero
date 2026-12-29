import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createTestLogger } from "@/__tests__/helpers";
import prisma from "@/utils/__mocks__/prisma";
import { ProviderRateLimitModeError } from "@/utils/email/rate-limit-mode-error";
import { SafeError } from "@/utils/error";
import type { ParsedMessage } from "@/utils/types";

vi.mock("server-only", () => ({}));
vi.mock("@/utils/prisma");
vi.mock("@/utils/email/provider", () => ({
  createEmailProvider: vi.fn(),
}));
vi.mock("@/utils/mcp/account-selection", () => ({
  listMcpEmailAccounts: vi.fn(),
  resolveMcpEmailAccount: vi.fn(),
}));
vi.mock("@/utils/messaging/chat-read/config", () => ({
  isChatReadEnabled: vi.fn(() => true),
}));
vi.mock("@/utils/messaging/chat-read/store", () => ({
  searchChatMessages: vi.fn(),
}));
vi.mock("@/utils/storage-ledger/search", () => ({
  searchStorageFiles: vi.fn(),
}));

import { createEmailProvider } from "@/utils/email/provider";
import {
  listMcpEmailAccounts,
  resolveMcpEmailAccount,
} from "@/utils/mcp/account-selection";
import { isChatReadEnabled } from "@/utils/messaging/chat-read/config";
import { searchChatMessages } from "@/utils/messaging/chat-read/store";
import { searchStorageFiles } from "@/utils/storage-ledger/search";
import { MailboxBusyError } from "@/utils/mcp/mailbox-budget";
import { searchEverything } from "./search-everything";

const logger = createTestLogger();

const workAccount = {
  id: "acc_work",
  email: "work@acme.example",
  name: "Work",
  provider: "google",
};

const homeAccount = {
  id: "acc_home",
  email: "home@outlook.example",
  name: "Home",
  provider: "microsoft",
};

function makeMessage(overrides: Partial<ParsedMessage> = {}): ParsedMessage {
  return {
    id: "msg-1",
    threadId: "thread-1",
    snippet: "Harbor lease renewal attached.",
    historyId: "",
    inline: [],
    subject: "Harbor lease",
    date: "2026-03-10T10:00:00.000Z",
    internalDate: String(Date.parse("2026-03-10T10:00:00.000Z")),
    labelIds: ["INBOX"],
    headers: {
      from: "Landlord <landlord@harbor.example>",
      to: "work@acme.example",
      cc: "legal@acme.example",
      subject: "Harbor lease",
      date: "2026-03-10T10:00:00.000Z",
      "message-id": "<lease-1@harbor.example>",
    },
    textPlain: "SECRET FULL BODY SHOULD NEVER APPEAR",
    textHtml: "<p>SECRET HTML BODY</p>",
    ...overrides,
  };
}

describe("searchEverything — mail, item shape, and deduplication", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(listMcpEmailAccounts).mockResolvedValue([
      workAccount,
      homeAccount,
    ]);
    vi.mocked(resolveMcpEmailAccount).mockImplementation(
      async ({ userId, emailAccountId }) => {
        if (userId !== "user_1") {
          throw new Error(
            "Email account not found for the authenticated user.",
          );
        }
        const match = [workAccount, homeAccount].find(
          (account) => account.id === emailAccountId,
        );
        if (!match) {
          throw new Error(
            "Email account not found for the authenticated user.",
          );
        }
        return match;
      },
    );
  });

  it("a person of only quotes or backslashes is no criterion", async () => {
    const result = await searchEverything({
      userId: "user_1",
      person: ' "" \\\\ " ',
      sources: ["mail"],
      logger,
    });

    expect(result.items).toEqual([]);
    expect(result.sources).toEqual([]);
    expect(listMcpEmailAccounts).not.toHaveBeenCalled();
    expect(createEmailProvider).not.toHaveBeenCalled();
  });

  it("returns no items and asks no source when text, person, and dates are all empty", async () => {
    const result = await searchEverything({
      userId: "user_1",
      text: "   ",
      person: "  ",
      sources: ["mail"],
      logger,
    });

    expect(result.items).toEqual([]);
    expect(result.sources).toEqual([]);
    expect(result.totals).toEqual({
      totalItems: 0,
      sourcesTotal: 0,
      sourcesDone: 0,
      sourcesOk: 0,
      hasMore: false,
    });
    expect(listMcpEmailAccounts).not.toHaveBeenCalled();
    expect(resolveMcpEmailAccount).not.toHaveBeenCalled();
    expect(createEmailProvider).not.toHaveBeenCalled();
  });

  it("treats empty quoted text as empty and asks no source", async () => {
    const result = await searchEverything({
      userId: "user_1",
      text: '""',
      sources: ["mail"],
      logger,
    });

    expect(result.items).toEqual([]);
    expect(listMcpEmailAccounts).not.toHaveBeenCalled();
  });

  it("queries every linked mailbox of the user in parallel and maps the unified item shape without bodies", async () => {
    const workSearch = vi.fn().mockResolvedValue({
      messages: [
        makeMessage({
          id: "gmail-1",
          threadId: "gmail-thread-1",
          date: "2026-03-10T10:00:00.000Z",
          internalDate: String(Date.parse("2026-03-10T10:00:00.000Z")),
          headers: {
            from: "Alice <alice@example.com>",
            to: "work@acme.example",
            subject: "Harbor lease",
            date: "2026-03-10T10:00:00.000Z",
            "message-id": "<gmail-only@example.com>",
          },
        }),
      ],
      nextPageToken: "gmail-next",
    });
    const homeSearch = vi.fn().mockResolvedValue({
      messages: [
        makeMessage({
          id: "outlook-1",
          threadId: "outlook-conv-1",
          externalUrl: "https://outlook.office.com/mail/id/outlook-1",
          subject: "Harbor parking",
          snippet: "Parking pass for April",
          date: "2026-03-12T15:30:00.000Z",
          internalDate: "2026-03-12T15:30:00.000Z",
          headers: {
            from: "Bob <bob@example.com>",
            to: "home@outlook.example",
            subject: "Harbor parking",
            date: "2026-03-12T15:30:00.000Z",
            "message-id": "<outlook-only@example.com>",
          },
        }),
      ],
    });
    vi.mocked(createEmailProvider).mockImplementation(
      async ({ emailAccountId }) =>
        ({
          searchMessages:
            emailAccountId === workAccount.id ? workSearch : homeSearch,
        }) as never,
    );

    const result = await searchEverything({
      userId: "user_1",
      text: "harbor lease",
      sources: ["mail"],
      limit: 5,
      logger,
    });

    expect(resolveMcpEmailAccount).toHaveBeenCalledWith({
      userId: "user_1",
      emailAccountId: workAccount.id,
    });
    expect(resolveMcpEmailAccount).toHaveBeenCalledWith({
      userId: "user_1",
      emailAccountId: homeAccount.id,
    });
    expect(workSearch).toHaveBeenCalledWith(
      expect.objectContaining({
        query: "",
        maxResults: 5,
        format: "metadata",
        mailboxSearch: expect.objectContaining({
          mailbox: "all",
          text: {
            kind: "text",
            field: "any",
            value: "harbor lease",
            match: "term",
          },
          excludedRoles: ["draft", "spam", "trash"],
        }),
      }),
    );
    expect(homeSearch).toHaveBeenCalledWith(
      expect.objectContaining({
        query: "",
        maxResults: 5,
        format: "metadata",
      }),
    );

    // Newest first across both mailboxes
    expect(result.items).toHaveLength(2);
    expect(result.items[0]).toEqual({
      kind: "email",
      id: "outlook-1",
      account: "home@outlook.example",
      accounts: ["home@outlook.example"],
      title: "Harbor parking",
      people: ["Bob <bob@example.com>", "home@outlook.example"],
      date: "2026-03-12T15:30:00.000Z",
      snippet: "Parking pass for April",
      threadId: "outlook-conv-1",
      open: {
        kind: "email",
        emailAccountId: "acc_home",
        messageId: "outlook-1",
        threadId: "outlook-conv-1",
        externalUrl: "https://outlook.office.com/mail/id/outlook-1",
        locations: [
          {
            emailAccountId: "acc_home",
            account: "home@outlook.example",
            messageId: "outlook-1",
            threadId: "outlook-conv-1",
            externalUrl: "https://outlook.office.com/mail/id/outlook-1",
          },
        ],
      },
    });
    expect(result.items[1]?.id).toBe("gmail-1");
    expect(JSON.stringify(result)).not.toContain("SECRET FULL BODY");
    expect(JSON.stringify(result)).not.toContain("SECRET HTML BODY");

    expect(result.sources).toEqual([
      {
        id: "mail:acc_work",
        kind: "mail",
        label: "work@acme.example",
        emailAccountId: "acc_work",
        provider: "google",
        state: "ok",
        count: 1,
        hasMore: true,
      },
      {
        id: "mail:acc_home",
        kind: "mail",
        label: "home@outlook.example",
        emailAccountId: "acc_home",
        provider: "microsoft",
        state: "ok",
        count: 1,
        hasMore: false,
      },
    ]);
    expect(result.totals).toEqual({
      totalItems: 2,
      sourcesTotal: 2,
      sourcesDone: 2,
      sourcesOk: 2,
      hasMore: true,
    });
  });

  it("collapses the same Message-ID in two mailboxes into one item naming both", async () => {
    const sharedWork = makeMessage({
      id: "gmail-copy",
      threadId: "gmail-thread",
      headers: {
        from: "Landlord <landlord@harbor.example>",
        to: "work@acme.example, home@outlook.example",
        subject: "Harbor lease",
        date: "2026-03-10T10:00:00.000Z",
        "message-id": " <Shared-123@harbor.example> ",
      },
    });
    const sharedHome = makeMessage({
      id: "outlook-copy",
      threadId: "outlook-thread",
      externalUrl: "https://outlook.office.com/mail/id/outlook-copy",
      headers: {
        from: "Landlord <landlord@harbor.example>",
        to: "work@acme.example, home@outlook.example",
        subject: "Harbor lease",
        date: "2026-03-10T10:00:00.000Z",
        "message-id": "shared-123@harbor.example",
      },
    });

    vi.mocked(createEmailProvider).mockImplementation(
      async ({ emailAccountId }) =>
        ({
          searchMessages: vi.fn().mockResolvedValue({
            messages: [
              emailAccountId === workAccount.id ? sharedWork : sharedHome,
            ],
          }),
        }) as never,
    );

    const result = await searchEverything({
      userId: "user_1",
      text: "harbor",
      sources: ["mail"],
      logger,
    });

    expect(result.items).toHaveLength(1);
    expect(result.items[0]?.accounts).toEqual([
      "work@acme.example",
      "home@outlook.example",
    ]);
    expect(result.items[0]?.open).toEqual({
      kind: "email",
      emailAccountId: "acc_work",
      messageId: "gmail-copy",
      threadId: "gmail-thread",
      locations: [
        {
          emailAccountId: "acc_work",
          account: "work@acme.example",
          messageId: "gmail-copy",
          threadId: "gmail-thread",
        },
        {
          emailAccountId: "acc_home",
          account: "home@outlook.example",
          messageId: "outlook-copy",
          threadId: "outlook-thread",
          externalUrl: "https://outlook.office.com/mail/id/outlook-copy",
        },
      ],
    });
  });

  it("keeps distinct messages separate when Message-ID header is absent", async () => {
    vi.mocked(createEmailProvider).mockImplementation(
      async ({ emailAccountId }) =>
        ({
          searchMessages: vi.fn().mockResolvedValue({
            messages: [
              makeMessage({
                id: `${emailAccountId}-msg`,
                headers: {
                  from: "sender@example.com",
                  to: "me@example.com",
                  subject: "No id",
                  date: "2026-03-10T10:00:00.000Z",
                  "message-id": "",
                },
              }),
            ],
          }),
        }) as never,
    );

    const result = await searchEverything({
      userId: "user_1",
      text: "no id",
      sources: ["mail"],
      logger,
    });

    expect(result.items).toHaveLength(2);
  });

  it("keeps two different messages with the same Message-ID in one mailbox as separate items", async () => {
    vi.mocked(listMcpEmailAccounts).mockResolvedValue([workAccount]);
    vi.mocked(createEmailProvider).mockResolvedValue({
      searchMessages: vi.fn().mockResolvedValue({
        messages: [
          makeMessage({
            id: "work-msg-1",
            threadId: "thread-1",
            subject: "First message",
            snippet: "First snippet",
            date: "2026-03-11T10:00:00.000Z",
            internalDate: String(Date.parse("2026-03-11T10:00:00.000Z")),
            headers: {
              from: "Alice <alice@example.com>",
              to: "work@acme.example",
              subject: "First message",
              date: "2026-03-11T10:00:00.000Z",
              "message-id": "<shared-same-box@example.com>",
            },
          }),
          makeMessage({
            id: "work-msg-2",
            threadId: "thread-2",
            subject: "Second message",
            snippet: "Second snippet",
            date: "2026-03-10T10:00:00.000Z",
            internalDate: String(Date.parse("2026-03-10T10:00:00.000Z")),
            headers: {
              from: "Bob <bob@example.com>",
              to: "work@acme.example",
              subject: "Second message",
              date: "2026-03-10T10:00:00.000Z",
              "message-id": "<shared-same-box@example.com>",
            },
          }),
        ],
      }),
    } as never);

    const events: Array<{
      addedIds: string[];
      mergedCount: number;
      itemsSoFar: number;
    }> = [];
    const result = await searchEverything({
      userId: "user_1",
      text: "message",
      sources: ["mail"],
      logger,
      onSourceResult: (event) => {
        events.push({
          addedIds: event.items.map((item) => item.id),
          mergedCount: event.merged.length,
          itemsSoFar: event.totals.itemsSoFar,
        });
      },
    });

    expect(events).toEqual([
      {
        addedIds: ["work-msg-1", "work-msg-2"],
        mergedCount: 0,
        itemsSoFar: 2,
      },
    ]);
    expect(result.items.map((item) => item.id)).toEqual([
      "work-msg-1",
      "work-msg-2",
    ]);
    expect(result.totals.totalItems).toBe(2);
  });

  it("leaves drafts, spam, and trash out of the results", async () => {
    const searchMessages = vi.fn().mockResolvedValue({
      messages: [
        makeMessage({
          id: "real-msg",
          labelIds: ["INBOX"],
          headers: {
            from: "a@example.com",
            to: "work@acme.example",
            subject: "Real",
            date: "2026-03-10T10:00:00.000Z",
            "message-id": "<real@example.com>",
          },
        }),
        makeMessage({
          id: "draft-msg",
          labelIds: ["DRAFT"],
          parentFolderType: "DRAFT",
          headers: {
            from: "work@acme.example",
            to: "a@example.com",
            subject: "Draft",
            date: "2026-03-11T10:00:00.000Z",
            "message-id": "<draft@example.com>",
          },
        }),
        makeMessage({
          id: "spam-msg",
          labelIds: ["SPAM"],
          parentFolderType: "SPAM",
          headers: {
            from: "spam@example.com",
            to: "work@acme.example",
            subject: "Spam",
            date: "2026-03-11T11:00:00.000Z",
            "message-id": "<spam@example.com>",
          },
        }),
        makeMessage({
          id: "trash-msg",
          labelIds: ["TRASH"],
          parentFolderType: "TRASH",
          headers: {
            from: "old@example.com",
            to: "work@acme.example",
            subject: "Trash",
            date: "2026-03-11T12:00:00.000Z",
            "message-id": "<trash@example.com>",
          },
        }),
      ],
    });
    vi.mocked(listMcpEmailAccounts).mockResolvedValue([workAccount]);
    vi.mocked(createEmailProvider).mockResolvedValue({
      searchMessages,
    } as never);

    const result = await searchEverything({
      userId: "user_1",
      text: "harbor",
      sources: ["mail"],
      logger,
    });

    expect(result.items.map((item) => item.id)).toEqual(["real-msg"]);
    expect(result.sources[0]?.count).toBe(1);
  });

  it("keeps stable ordering so later sources never reorder what one source returned", async () => {
    const sameDate = "2026-03-10T10:00:00.000Z";
    let resolveHome!: (value: { messages: ParsedMessage[] }) => void;
    const homeReady = new Promise<void>((resolve) => {
      vi.mocked(createEmailProvider).mockImplementation(
        async ({ emailAccountId }) => {
          if (emailAccountId === workAccount.id) {
            return {
              searchMessages: vi.fn().mockResolvedValue({
                messages: [
                  makeMessage({
                    id: "work-first",
                    date: sameDate,
                    internalDate: String(Date.parse(sameDate)),
                    headers: {
                      from: "a@example.com",
                      to: "work@acme.example",
                      subject: "First",
                      date: sameDate,
                      "message-id": "<work-first@example.com>",
                    },
                  }),
                  makeMessage({
                    id: "work-second",
                    date: sameDate,
                    internalDate: String(Date.parse(sameDate)),
                    headers: {
                      from: "b@example.com",
                      to: "work@acme.example",
                      subject: "Second",
                      date: sameDate,
                      "message-id": "<work-second@example.com>",
                    },
                  }),
                ],
              }),
            } as never;
          }
          return {
            searchMessages: vi.fn().mockImplementation(
              () =>
                new Promise<{ messages: ParsedMessage[] }>((resolveSearch) => {
                  resolveHome = resolveSearch;
                  resolve();
                }),
            ),
          } as never;
        },
      );
    });

    const promise = searchEverything({
      userId: "user_1",
      text: "harbor",
      sources: ["mail"],
      logger,
    });

    await homeReady;
    resolveHome({
      messages: [
        makeMessage({
          id: "home-tie",
          date: sameDate,
          internalDate: String(Date.parse(sameDate)),
          headers: {
            from: "c@example.com",
            to: "home@outlook.example",
            subject: "Tie",
            date: sameDate,
            "message-id": "<home-tie@example.com>",
          },
        }),
      ],
    });

    const result = await promise;
    expect(result.items.map((item) => item.id)).toEqual([
      "work-first",
      "work-second",
      "home-tie",
    ]);
  });

  it("keeps the copy that answered first in both the stream and final list when mailbox B answers before A", async () => {
    const sameDate = "2026-03-10T10:00:00.000Z";
    let resolveWork!: (value: { messages: ParsedMessage[] }) => void;
    const workStarted = new Promise<void>((resolve) => {
      vi.mocked(createEmailProvider).mockImplementation(
        async ({ emailAccountId }) => {
          if (emailAccountId === workAccount.id) {
            return {
              searchMessages: vi.fn().mockImplementation(
                () =>
                  new Promise<{ messages: ParsedMessage[] }>(
                    (resolveSearch) => {
                      resolveWork = resolveSearch;
                      resolve();
                    },
                  ),
              ),
            } as never;
          }
          return {
            searchMessages: vi.fn().mockResolvedValue({
              messages: [
                makeMessage({
                  id: "home-shared",
                  threadId: "home-thread",
                  externalUrl: "https://outlook.office.com/mail/id/home-shared",
                  date: sameDate,
                  internalDate: String(Date.parse(sameDate)),
                  headers: {
                    from: "Landlord <landlord@harbor.example>",
                    to: "work@acme.example, home@outlook.example",
                    subject: "Harbor lease",
                    date: sameDate,
                    "message-id": "<shared-ba@harbor.example>",
                  },
                }),
                makeMessage({
                  id: "home-tie",
                  threadId: "home-tie-thread",
                  date: sameDate,
                  internalDate: String(Date.parse(sameDate)),
                  headers: {
                    from: "Bob <bob@example.com>",
                    to: "home@outlook.example",
                    subject: "Home only",
                    date: sameDate,
                    "message-id": "<home-tie@harbor.example>",
                  },
                }),
              ],
            }),
          } as never;
        },
      );
    });

    const events: Array<{
      sourceId: string;
      addedIds: string[];
      merged: Array<{ id: string; accounts: string[] }>;
    }> = [];
    const searchPromise = searchEverything({
      userId: "user_1",
      text: "harbor",
      sources: ["mail"],
      logger,
      onSourceResult: (event) => {
        events.push({
          sourceId: event.source.id,
          addedIds: event.items.map((item) => item.id),
          merged: event.merged.map((m) => ({ id: m.id, accounts: m.accounts })),
        });
      },
    });

    await workStarted;
    // Let mailbox B (home) settle before releasing mailbox A (work).
    await new Promise((resolve) => setTimeout(resolve, 0));

    resolveWork({
      messages: [
        makeMessage({
          id: "work-shared",
          threadId: "work-thread",
          date: sameDate,
          internalDate: String(Date.parse(sameDate)),
          headers: {
            from: "Landlord <landlord@harbor.example>",
            to: "work@acme.example, home@outlook.example",
            subject: "Harbor lease",
            date: sameDate,
            "message-id": "<shared-ba@harbor.example>",
          },
        }),
        makeMessage({
          id: "work-tie",
          threadId: "work-tie-thread",
          date: sameDate,
          internalDate: String(Date.parse(sameDate)),
          headers: {
            from: "Alice <alice@example.com>",
            to: "work@acme.example",
            subject: "Work only",
            date: sameDate,
            "message-id": "<work-tie@harbor.example>",
          },
        }),
      ],
    });

    const result = await searchPromise;

    expect(events).toEqual([
      {
        sourceId: "mail:acc_home",
        addedIds: ["home-shared", "home-tie"],
        merged: [],
      },
      {
        sourceId: "mail:acc_work",
        addedIds: ["work-tie"],
        merged: [
          {
            id: "home-shared",
            accounts: ["home@outlook.example", "work@acme.example"],
          },
        ],
      },
    ]);
    expect(result.items.map((item) => item.id)).toEqual([
      "home-shared",
      "home-tie",
      "work-tie",
    ]);
    expect(result.items[0]).toMatchObject({
      id: "home-shared",
      account: "home@outlook.example",
      accounts: ["home@outlook.example", "work@acme.example"],
      open: {
        kind: "email",
        emailAccountId: "acc_home",
        messageId: "home-shared",
        threadId: "home-thread",
        locations: [
          expect.objectContaining({
            emailAccountId: "acc_home",
            messageId: "home-shared",
          }),
          expect.objectContaining({
            emailAccountId: "acc_work",
            messageId: "work-shared",
          }),
        ],
      },
    });
  });

  it("never reads another user's account id when passed in emailAccountIds", async () => {
    const result = await searchEverything({
      userId: "user_1",
      text: "harbor",
      emailAccountIds: ["acc_other_user"],
      sources: ["mail"],
      logger,
    });

    expect(result.items).toEqual([]);
    expect(resolveMcpEmailAccount).not.toHaveBeenCalled();
    expect(createEmailProvider).not.toHaveBeenCalled();
  });

  it("uses phrase match when the whole text is wrapped in double quotes and drops stray quotes otherwise", async () => {
    const searchMessages = vi.fn().mockResolvedValue({ messages: [] });
    vi.mocked(listMcpEmailAccounts).mockResolvedValue([workAccount]);
    vi.mocked(createEmailProvider).mockResolvedValue({
      searchMessages,
    } as never);

    await searchEverything({
      userId: "user_1",
      text: '"harbor lease"',
      sources: ["mail"],
      logger,
    });
    expect(searchMessages).toHaveBeenLastCalledWith(
      expect.objectContaining({
        mailboxSearch: expect.objectContaining({
          text: {
            kind: "text",
            field: "any",
            value: "harbor lease",
            match: "phrase",
          },
        }),
      }),
    );

    await searchEverything({
      userId: "user_1",
      text: '"harbor lease',
      sources: ["mail"],
      logger,
    });
    expect(searchMessages).toHaveBeenLastCalledWith(
      expect.objectContaining({
        mailboxSearch: expect.objectContaining({
          text: {
            kind: "text",
            field: "any",
            value: "harbor lease",
            match: "term",
          },
        }),
      }),
    );
  });
});

describe("searchEverything — chats and files", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(isChatReadEnabled).mockReturnValue(true);
    vi.mocked(listMcpEmailAccounts).mockResolvedValue([
      workAccount,
      homeAccount,
    ]);
    vi.mocked(resolveMcpEmailAccount).mockImplementation(
      async ({ emailAccountId }) =>
        emailAccountId === workAccount.id ? workAccount : homeAccount,
    );
    prisma.chatReadConnection.findMany.mockResolvedValue([]);
    vi.mocked(searchChatMessages).mockResolvedValue([]);
    vi.mocked(searchStorageFiles).mockResolvedValue({
      files: [],
      nextCursor: undefined,
      sources: [],
    });
  });

  it("asks two mailboxes, one chat link, and files at the same time and merges them newest first", async () => {
    const workSearch = vi.fn().mockResolvedValue({
      messages: [
        makeMessage({
          id: "mail-1",
          threadId: "thread-mail-1",
          subject: "Harbor lease email",
          date: "2026-03-10T10:00:00.000Z",
          internalDate: String(Date.parse("2026-03-10T10:00:00.000Z")),
          headers: {
            from: "Alice <alice@example.com>",
            to: "work@acme.example",
            subject: "Harbor lease email",
            date: "2026-03-10T10:00:00.000Z",
            "message-id": "<mail-1@example.com>",
          },
        }),
      ],
    });
    const homeSearch = vi.fn().mockResolvedValue({ messages: [] });
    vi.mocked(createEmailProvider).mockImplementation(
      async ({ emailAccountId }) =>
        ({
          searchMessages:
            emailAccountId === workAccount.id ? workSearch : homeSearch,
        }) as never,
    );

    prisma.chatReadConnection.findMany.mockResolvedValue([
      {
        id: "conn_slack_1",
        emailAccountId: workAccount.id,
        provider: "SLACK",
        isConnected: true,
        workspaceName: "Acme",
      },
    ] as never);
    vi.mocked(searchChatMessages).mockResolvedValue([
      {
        id: "chat-1",
        connectionId: "conn_slack_1",
        providerMessageId: "1773300000.000100",
        senderId: "U1",
        senderName: "Alice",
        sentAt: new Date("2026-03-12T08:00:00.000Z"),
        text: "Uploaded the signed harbor lease PDF",
        permalink: "https://acme.slack.com/archives/C1/p1773300000000100",
        threadId: null,
        isRead: true,
        conversationId: "conv-1",
        conversationName: "#leases",
        provider: "SLACK",
      },
    ]);
    vi.mocked(searchStorageFiles).mockResolvedValue({
      files: [
        {
          id: "file-1",
          emailAccountId: workAccount.id,
          name: "Harbor-Lease-2026.pdf",
          source: "google",
          sourceLabel: "Google Drive",
          spaceId: null,
          spaceName: null,
          mimeType: "application/pdf",
          folder: "/Contracts/2026",
          sizeBytes: 42_000,
          modifiedAt: new Date("2026-03-11T14:00:00.000Z"),
          link: "https://drive.google.com/file/d/file-1/view",
          openUrl: "https://drive.google.com/file/d/file-1/view",
          fileId: "file-1",
          owner: null,
          sourceSenderName: null,
          sourceMessageId: "mail-1",
        },
      ],
      nextCursor: "cursor-next",
      sources: [],
    });

    const result = await searchEverything({
      userId: "user_1",
      text: '"harbor lease"',
      person: "Alice",
      from: "2026-03-01T00:00:00.000Z",
      to: "2026-03-15T00:00:00.000Z",
      limit: 5,
      logger,
    });

    expect(workSearch).toHaveBeenCalledTimes(1);
    expect(homeSearch).toHaveBeenCalledTimes(1);
    expect(searchChatMessages).toHaveBeenCalledWith({
      emailAccountId: workAccount.id,
      source: "SLACK",
      person: "Alice",
      text: "harbor lease",
      from: new Date("2026-03-01T00:00:00.000Z"),
      to: new Date("2026-03-15T00:00:00.000Z"),
      limit: 6,
      signal: expect.any(AbortSignal),
    });
    expect(searchStorageFiles).toHaveBeenCalledWith({
      userId: "user_1",
      emailAccountId: undefined,
      filters: {
        query: "harbor lease",
        modifiedFrom: new Date("2026-03-01T00:00:00.000Z"),
        modifiedTo: new Date("2026-03-15T00:00:00.000Z"),
        senderEmail: "Alice",
        limit: 5,
      },
      signal: expect.any(AbortSignal),
    });

    expect(result.items.map((item) => [item.kind, item.id])).toEqual([
      ["chat", "chat-1"],
      ["file", "file-1"],
      ["email", "mail-1"],
    ]);
    expect(result.items[0]).toEqual({
      kind: "chat",
      id: "chat-1",
      account: "Slack (Acme)",
      accounts: ["Slack (Acme)"],
      title: "#leases",
      people: ["Alice"],
      date: "2026-03-12T08:00:00.000Z",
      snippet: "Uploaded the signed harbor lease PDF",
      threadId: "conv-1",
      open: {
        kind: "chat",
        emailAccountId: workAccount.id,
        provider: "SLACK",
        conversationId: "conv-1",
        messageId: "chat-1",
        threadId: null,
        permalink: "https://acme.slack.com/archives/C1/p1773300000000100",
      },
    });
    expect(result.items[1]).toEqual({
      kind: "file",
      id: "file-1",
      account: "Google Drive",
      accounts: ["Google Drive"],
      title: "Harbor-Lease-2026.pdf",
      people: [],
      date: "2026-03-11T14:00:00.000Z",
      snippet: "/Contracts/2026",
      threadId: null,
      open: {
        kind: "file",
        emailAccountId: workAccount.id,
        fileId: "file-1",
        source: "google",
        url: "https://drive.google.com/file/d/file-1/view",
        folder: "/Contracts/2026",
        sourceMessageId: "mail-1",
      },
    });
    expect(result.sources).toEqual([
      {
        id: "mail:acc_work",
        kind: "mail",
        label: "work@acme.example",
        emailAccountId: "acc_work",
        provider: "google",
        state: "ok",
        count: 1,
        hasMore: false,
      },
      {
        id: "mail:acc_home",
        kind: "mail",
        label: "home@outlook.example",
        emailAccountId: "acc_home",
        provider: "microsoft",
        state: "ok",
        count: 0,
        hasMore: false,
      },
      {
        id: "chats:acc_work:SLACK",
        kind: "chats",
        label: "Slack (Acme)",
        emailAccountId: "acc_work",
        provider: "SLACK",
        state: "ok",
        count: 1,
        hasMore: false,
      },
      {
        id: "files",
        kind: "files",
        label: "Files",
        state: "ok",
        count: 1,
        hasMore: true,
      },
    ]);
  });

  it("sets hasMore on chats when searchChatMessages returns more than limit rows", async () => {
    prisma.chatReadConnection.findMany.mockResolvedValue([
      {
        id: "conn_teams_1",
        emailAccountId: homeAccount.id,
        provider: "TEAMS",
        isConnected: true,
        workspaceName: null,
      },
    ] as never);
    vi.mocked(searchChatMessages).mockResolvedValue([
      {
        id: "chat-1",
        connectionId: "conn_teams_1",
        providerMessageId: "m1",
        senderId: "u1",
        senderName: "Alice",
        sentAt: new Date("2026-03-12T08:00:00.000Z"),
        text: "First",
        permalink: null,
        threadId: null,
        isRead: true,
        conversationId: "conv-1",
        conversationName: "Lease chat",
        provider: "TEAMS",
      },
      {
        id: "chat-2",
        connectionId: "conn_teams_1",
        providerMessageId: "m2",
        senderId: "u1",
        senderName: "Alice",
        sentAt: new Date("2026-03-11T08:00:00.000Z"),
        text: "Second",
        permalink: null,
        threadId: null,
        isRead: true,
        conversationId: "conv-1",
        conversationName: "Lease chat",
        provider: "TEAMS",
      },
    ]);

    const result = await searchEverything({
      userId: "user_1",
      text: "lease",
      sources: ["chats"],
      limit: 1,
      logger,
    });

    expect(result.items).toHaveLength(1);
    expect(result.sources[0]).toMatchObject({
      id: "chats:acc_home:TEAMS",
      label: "Teams",
      state: "ok",
      count: 1,
      hasMore: true,
    });
  });

  it("reports switched-off chats without error when chat-read is disabled or disconnected", async () => {
    vi.mocked(isChatReadEnabled).mockReturnValue(false);
    const disabled = await searchEverything({
      userId: "user_1",
      text: "lease",
      sources: ["chats"],
      logger,
    });
    expect(disabled.items).toEqual([]);
    expect(disabled.sources).toEqual([
      {
        id: "chats",
        kind: "chats",
        label: "Chats",
        state: "switched_off",
        count: 0,
        hasMore: false,
      },
    ]);
    expect(prisma.chatReadConnection.findMany).not.toHaveBeenCalled();
    expect(searchChatMessages).not.toHaveBeenCalled();

    vi.mocked(isChatReadEnabled).mockReturnValue(true);
    prisma.chatReadConnection.findMany.mockResolvedValue([
      {
        id: "conn_slack_off",
        emailAccountId: workAccount.id,
        provider: "SLACK",
        isConnected: false,
        workspaceName: "Acme",
      },
    ] as never);

    const disconnected = await searchEverything({
      userId: "user_1",
      text: "lease",
      sources: ["chats"],
      logger,
    });
    expect(disconnected.items).toEqual([]);
    expect(disconnected.sources).toEqual([
      {
        id: "chats:acc_work:SLACK",
        kind: "chats",
        label: "Slack (Acme)",
        emailAccountId: "acc_work",
        provider: "SLACK",
        state: "switched_off",
        count: 0,
        hasMore: false,
      },
    ]);
    expect(searchChatMessages).not.toHaveBeenCalled();
  });

  it("keeps equal chat providerMessageIds from two connections as separate items", async () => {
    prisma.chatReadConnection.findMany.mockResolvedValue([
      {
        id: "conn_slack_work",
        emailAccountId: workAccount.id,
        provider: "SLACK",
        isConnected: true,
        workspaceName: "Acme",
      },
      {
        id: "conn_slack_home",
        emailAccountId: homeAccount.id,
        provider: "SLACK",
        isConnected: true,
        workspaceName: "Personal",
      },
    ] as never);
    vi.mocked(searchChatMessages).mockImplementation(
      async ({ emailAccountId }) => {
        if (emailAccountId === workAccount.id) {
          return [
            {
              id: "chat-work-1",
              connectionId: "conn_slack_work",
              providerMessageId: "1700000000.000100",
              senderId: "U1",
              senderName: "Alice",
              sentAt: new Date("2026-03-12T10:00:00.000Z"),
              text: "Work harbor note",
              permalink: "https://acme.slack.com/archives/C1/p1",
              threadId: null,
              isRead: true,
              conversationId: "conv-work",
              conversationName: "#work",
              provider: "SLACK",
            },
          ];
        }
        return [
          {
            id: "chat-home-1",
            connectionId: "conn_slack_home",
            providerMessageId: "1700000000.000100",
            senderId: "U2",
            senderName: "Bob",
            sentAt: new Date("2026-03-12T09:00:00.000Z"),
            text: "Home harbor note",
            permalink: "https://personal.slack.com/archives/C2/p1",
            threadId: null,
            isRead: true,
            conversationId: "conv-home",
            conversationName: "#home",
            provider: "SLACK",
          },
        ];
      },
    );

    const mergedEvents: number[] = [];
    const result = await searchEverything({
      userId: "user_1",
      text: "harbor",
      sources: ["chats"],
      logger,
      onSourceResult: (event) => {
        mergedEvents.push(event.merged.length);
      },
    });

    expect(mergedEvents).toEqual([0, 0]);
    expect(result.items.map((item) => [item.id, item.account])).toEqual([
      ["chat-work-1", "Slack (Acme)"],
      ["chat-home-1", "Slack (Personal)"],
    ]);
    expect(result.items.every((item) => item.accounts.length === 1)).toBe(true);
    expect(result.totals.totalItems).toBe(2);
  });

  it("never reads chats or files for another user's account id", async () => {
    // Chats and files start without the mailbox list but are scoped by userId,
    // so another user's account id reads nothing of theirs.
    prisma.chatReadConnection.findMany.mockResolvedValue([]);
    vi.mocked(searchStorageFiles).mockResolvedValue({
      files: [],
      nextCursor: undefined,
      sources: [],
    });

    const result = await searchEverything({
      userId: "user_1",
      text: "lease",
      emailAccountIds: ["acc_other_user"],
      sources: ["mail", "chats", "files"],
      logger,
    });

    expect(result.items).toEqual([]);
    expect(prisma.chatReadConnection.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          emailAccountId: { in: ["acc_other_user"] },
          emailAccount: { userId: "user_1" },
        },
      }),
    );
    expect(searchStorageFiles).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: "user_1",
        emailAccountId: "acc_other_user",
      }),
    );
    expect(searchChatMessages).not.toHaveBeenCalled();
    expect(createEmailProvider).not.toHaveBeenCalled();
  });

  it("passes multi-account ids into searchStorageFiles so two of three accounts report the right count and hasMore", async () => {
    const thirdAccount = {
      id: "acc_third",
      email: "third@acme.example",
      name: "Third",
      provider: "google",
    };
    vi.mocked(listMcpEmailAccounts).mockResolvedValue([
      workAccount,
      homeAccount,
      thirdAccount,
    ]);

    const allFiles: Awaited<ReturnType<typeof searchStorageFiles>>["files"] = [
      {
        id: "third-newest-1",
        owner: null,
        sourceSenderName: null,
        emailAccountId: thirdAccount.id,
        name: "Lease-third-1.pdf",
        source: "google",
        fileId: "third-newest-1",
        sourceLabel: "Google Drive",
        spaceId: null,
        spaceName: null,
        mimeType: "application/pdf",
        folder: "/",
        sizeBytes: 100,
        modifiedAt: new Date("2026-03-20T10:00:00.000Z"),
        link: "https://example.com/third-1",
        openUrl: "https://example.com/third-1",
        sourceMessageId: null,
      },
      {
        id: "third-newest-2",
        owner: null,
        sourceSenderName: null,
        emailAccountId: thirdAccount.id,
        name: "Lease-third-2.pdf",
        source: "google",
        fileId: "third-newest-2",
        sourceLabel: "Google Drive",
        spaceId: null,
        spaceName: null,
        mimeType: "application/pdf",
        folder: "/",
        sizeBytes: 100,
        modifiedAt: new Date("2026-03-19T10:00:00.000Z"),
        link: "https://example.com/third-2",
        openUrl: "https://example.com/third-2",
        sourceMessageId: null,
      },
      {
        id: "work-file-1",
        owner: null,
        sourceSenderName: null,
        emailAccountId: workAccount.id,
        name: "Lease-work.pdf",
        source: "google",
        fileId: "work-file-1",
        sourceLabel: "Google Drive",
        spaceId: null,
        spaceName: null,
        mimeType: "application/pdf",
        folder: "/",
        sizeBytes: 100,
        modifiedAt: new Date("2026-03-15T10:00:00.000Z"),
        link: "https://example.com/work-1",
        openUrl: "https://example.com/work-1",
        sourceMessageId: null,
      },
      {
        id: "home-file-1",
        owner: null,
        sourceSenderName: null,
        emailAccountId: homeAccount.id,
        name: "Lease-home.pdf",
        source: "microsoft",
        fileId: "home-file-1",
        sourceLabel: "OneDrive",
        spaceId: null,
        spaceName: null,
        mimeType: "application/pdf",
        folder: "/",
        sizeBytes: 100,
        modifiedAt: new Date("2026-03-14T10:00:00.000Z"),
        link: "https://example.com/home-1",
        openUrl: "https://example.com/home-1",
        sourceMessageId: null,
      },
    ];

    vi.mocked(searchStorageFiles).mockImplementation(
      async ({ emailAccountId, emailAccountIds, filters }) => {
        const scoped = allFiles.filter((file) => {
          if (emailAccountId) return file.emailAccountId === emailAccountId;
          if (emailAccountIds) {
            return emailAccountIds.includes(file.emailAccountId);
          }
          return true;
        });
        const hasMore = scoped.length > filters.limit;
        const page = hasMore ? scoped.slice(0, filters.limit) : scoped;
        return {
          files: page,
          nextCursor: hasMore ? page.at(-1)?.id : undefined,
          sources: [],
        };
      },
    );

    const exactTwo = await searchEverything({
      userId: "user_1",
      text: "lease",
      emailAccountIds: [workAccount.id, homeAccount.id],
      sources: ["files"],
      limit: 2,
      logger,
    });

    expect(searchStorageFiles).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: "user_1",
        emailAccountIds: [workAccount.id, homeAccount.id],
      }),
    );
    expect(exactTwo.items.map((item) => item.id)).toEqual([
      "work-file-1",
      "home-file-1",
    ]);
    expect(exactTwo.sources[0]).toMatchObject({
      id: "files",
      state: "ok",
      count: 2,
      hasMore: false,
    });

    const limitedToOne = await searchEverything({
      userId: "user_1",
      text: "lease",
      emailAccountIds: [workAccount.id, homeAccount.id],
      sources: ["files"],
      limit: 1,
      logger,
    });

    expect(limitedToOne.items.map((item) => item.id)).toEqual(["work-file-1"]);
    expect(limitedToOne.sources[0]).toMatchObject({
      id: "files",
      state: "ok",
      count: 1,
      hasMore: true,
    });
  });
});

describe("searchEverything — timeouts and source states", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(isChatReadEnabled).mockReturnValue(true);
    vi.mocked(listMcpEmailAccounts).mockResolvedValue([
      workAccount,
      homeAccount,
    ]);
    vi.mocked(resolveMcpEmailAccount).mockImplementation(
      async ({ emailAccountId }) =>
        emailAccountId === workAccount.id ? workAccount : homeAccount,
    );
    prisma.chatReadConnection.findMany.mockResolvedValue([]);
    vi.mocked(searchChatMessages).mockResolvedValue([]);
    vi.mocked(searchStorageFiles).mockResolvedValue({
      files: [],
      nextCursor: undefined,
      sources: [],
    });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("answers after 8 seconds with the other sources when one source never answers", async () => {
    vi.useFakeTimers();

    vi.mocked(createEmailProvider).mockImplementation(
      async ({ emailAccountId }) => {
        if (emailAccountId === workAccount.id) {
          return {
            searchMessages: vi.fn().mockResolvedValue({
              messages: [
                makeMessage({
                  id: "fast-mail",
                  headers: {
                    from: "alice@example.com",
                    to: "work@acme.example",
                    subject: "Fast reply",
                    date: "2026-03-10T10:00:00.000Z",
                    "message-id": "<fast-mail@example.com>",
                  },
                }),
              ],
            }),
          } as never;
        }
        return {
          searchMessages: vi
            .fn()
            .mockImplementation(() => new Promise(() => {})),
        } as never;
      },
    );

    vi.mocked(searchStorageFiles).mockResolvedValue({
      files: [
        {
          id: "fast-file",
          owner: null,
          sourceSenderName: null,
          emailAccountId: workAccount.id,
          name: "Lease.pdf",
          source: "raven_drive",
          fileId: "fast-file",
          sourceLabel: "Raven Drive",
          spaceId: null,
          spaceName: null,
          mimeType: "application/pdf",
          folder: "/",
          sizeBytes: 1200,
          modifiedAt: new Date("2026-03-11T10:00:00.000Z"),
          link: "https://example.com/file/fast-file",
          openUrl: "https://example.com/file/fast-file",
          sourceMessageId: null,
        },
      ],
      nextCursor: undefined,
      sources: [],
    });

    const settled: string[] = [];
    const searchPromise = searchEverything({
      userId: "user_1",
      text: "lease",
      sources: ["mail", "files"],
      logger,
      onSourceResult: (event) => {
        settled.push(`${event.source.id}:${event.source.state}`);
      },
    });

    await vi.advanceTimersByTimeAsync(7999);
    expect(settled).toContain("mail:acc_work:ok");
    expect(settled).toContain("files:ok");
    expect(settled).not.toContain("mail:acc_home:slow");

    await vi.advanceTimersByTimeAsync(1);
    const result = await searchPromise;

    expect(result.items.map((item) => item.id)).toEqual([
      "fast-file",
      "fast-mail",
    ]);
    expect(result.sources).toEqual([
      expect.objectContaining({
        id: "mail:acc_work",
        label: "work@acme.example",
        state: "ok",
        count: 1,
        hasMore: false,
      }),
      expect.objectContaining({
        id: "mail:acc_home",
        label: "home@outlook.example",
        state: "slow",
        count: 0,
        hasMore: false,
      }),
      expect.objectContaining({
        id: "files",
        label: "Files",
        state: "ok",
        count: 1,
        hasMore: false,
      }),
    ]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("names an expired mailbox link and a switched-off chat while returning working sources", async () => {
    vi.mocked(isChatReadEnabled).mockReturnValue(false);
    vi.mocked(createEmailProvider).mockImplementation(
      async ({ emailAccountId }) => {
        if (emailAccountId === workAccount.id) {
          throw new SafeError("No refresh token");
        }
        return {
          searchMessages: vi.fn().mockResolvedValue({
            messages: [
              makeMessage({
                id: "home-ok",
                headers: {
                  from: "bob@example.com",
                  to: "home@outlook.example",
                  subject: "Still works",
                  date: "2026-03-12T10:00:00.000Z",
                  "message-id": "<home-ok@example.com>",
                },
              }),
            ],
          }),
        } as never;
      },
    );

    const result = await searchEverything({
      userId: "user_1",
      text: "lease",
      logger,
    });

    expect(result.items.map((item) => item.id)).toEqual(["home-ok"]);
    expect(result.sources).toEqual([
      expect.objectContaining({
        id: "mail:acc_work",
        label: "work@acme.example",
        state: "link_expired",
        count: 0,
        hasMore: false,
      }),
      expect.objectContaining({
        id: "mail:acc_home",
        label: "home@outlook.example",
        state: "ok",
        count: 1,
        hasMore: false,
      }),
      expect.objectContaining({
        id: "chats",
        label: "Chats",
        state: "switched_off",
        count: 0,
        hasMore: false,
      }),
      expect.objectContaining({
        id: "files",
        label: "Files",
        state: "ok",
        count: 0,
        hasMore: false,
      }),
    ]);
  });

  it("classifies expired Microsoft authorization and invalid_grant as link_expired", async () => {
    vi.mocked(createEmailProvider).mockImplementation(
      async ({ emailAccountId }) => {
        if (emailAccountId === workAccount.id) {
          throw new Error("invalid_grant: Token has been expired or revoked.");
        }
        throw new SafeError(
          "Your Microsoft authorization has expired. Please sign out and log in again to reconnect your account.",
        );
      },
    );

    const result = await searchEverything({
      userId: "user_1",
      text: "lease",
      sources: ["mail"],
      logger,
    });

    expect(
      result.sources.map((source) => [source.label, source.state]),
    ).toEqual([
      ["work@acme.example", "link_expired"],
      ["home@outlook.example", "link_expired"],
    ]);
  });

  it("classifies provider rate-limit mode as busy with a retry time", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-03-15T10:00:00.000Z"));
    const retryAt = new Date("2026-03-15T10:00:45.000Z");

    vi.mocked(createEmailProvider).mockImplementation(
      async ({ emailAccountId }) => {
        if (emailAccountId === workAccount.id) {
          throw new ProviderRateLimitModeError({
            provider: "google",
            retryAt,
          });
        }
        return {
          searchMessages: vi.fn().mockResolvedValue({ messages: [] }),
        } as never;
      },
    );

    const result = await searchEverything({
      userId: "user_1",
      text: "lease",
      sources: ["mail"],
      logger,
    });

    expect(result.sources[0]).toEqual({
      id: "mail:acc_work",
      kind: "mail",
      label: "work@acme.example",
      emailAccountId: "acc_work",
      provider: "google",
      state: "busy",
      count: 0,
      hasMore: false,
      retryAt: "2026-03-15T10:00:45.000Z",
      retryAfterSeconds: 45,
    });
    expect(result.sources[1]?.state).toBe("ok");
  });

  it("starts files and chat links at the same time as mailboxes and ends after 8 seconds when the list of mailboxes never comes", async () => {
    vi.useFakeTimers();

    vi.mocked(listMcpEmailAccounts).mockImplementation(
      () => new Promise(() => {}),
    );
    prisma.chatReadConnection.findMany.mockResolvedValue([
      {
        id: "conn_slack_1",
        emailAccountId: workAccount.id,
        provider: "SLACK",
        isConnected: true,
        workspaceName: "Acme",
      },
    ] as never);
    vi.mocked(searchChatMessages).mockResolvedValue([
      {
        id: "chat-early",
        connectionId: "conn_slack_1",
        providerMessageId: "ts-early",
        senderId: "U1",
        senderName: "Alice",
        sentAt: new Date("2026-03-12T08:00:00.000Z"),
        text: "Early chat hit",
        permalink: null,
        threadId: null,
        isRead: true,
        conversationId: "conv-1",
        conversationName: "#leases",
        provider: "SLACK",
      },
    ]);
    vi.mocked(searchStorageFiles).mockResolvedValue({
      files: [
        {
          id: "file-early",
          owner: null,
          sourceSenderName: null,
          emailAccountId: workAccount.id,
          name: "Lease.pdf",
          source: "google",
          fileId: "file-early",
          sourceLabel: "Google Drive",
          spaceId: null,
          spaceName: null,
          mimeType: "application/pdf",
          folder: "/",
          sizeBytes: 100,
          modifiedAt: new Date("2026-03-11T08:00:00.000Z"),
          link: "https://drive.google.com/file/d/file-early/view",
          openUrl: "https://drive.google.com/file/d/file-early/view",
          sourceMessageId: null,
        },
      ],
      nextCursor: undefined,
      sources: [],
    });

    const arrivedSources: string[] = [];
    const searchPromise = searchEverything({
      userId: "user_1",
      text: "lease",
      logger,
      onSourceResult: (event) => {
        arrivedSources.push(`${event.source.id}:${event.source.state}`);
      },
    });

    // Chats and files run concurrently with listMcpEmailAccounts and settle well before 8s.
    await vi.advanceTimersByTimeAsync(1000);
    expect(arrivedSources).toContain("chats:acc_work:SLACK:ok");
    expect(arrivedSources).toContain("files:ok");
    expect(arrivedSources).not.toContain("mail:slow");

    await vi.advanceTimersByTimeAsync(7000);
    const result = await searchPromise;

    expect(result.items.map((item) => item.id)).toEqual([
      "chat-early",
      "file-early",
    ]);
    expect(result.sources).toEqual([
      expect.objectContaining({
        id: "mail",
        kind: "mail",
        state: "slow",
        count: 0,
        hasMore: false,
      }),
      expect.objectContaining({
        id: "chats:acc_work:SLACK",
        state: "ok",
        count: 1,
      }),
      expect.objectContaining({
        id: "files",
        state: "ok",
        count: 1,
      }),
    ]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("starts mailboxes without waiting for a slow chat links lookup and ends chats after 8 seconds", async () => {
    vi.useFakeTimers();

    vi.mocked(listMcpEmailAccounts).mockResolvedValue([workAccount]);
    vi.mocked(createEmailProvider).mockResolvedValue({
      searchMessages: vi.fn().mockResolvedValue({
        messages: [
          makeMessage({
            id: "fast-mail",
            headers: {
              from: "alice@example.com",
              to: "work@acme.example",
              subject: "Fast mail",
              date: "2026-03-10T10:00:00.000Z",
              "message-id": "<fast-mail@example.com>",
            },
          }),
        ],
      }),
    } as never);
    prisma.chatReadConnection.findMany.mockImplementation(
      () => new Promise(() => {}) as never,
    );

    const arrivedSources: string[] = [];
    const searchPromise = searchEverything({
      userId: "user_1",
      text: "lease",
      sources: ["mail", "chats"],
      logger,
      onSourceResult: (event) => {
        arrivedSources.push(`${event.source.id}:${event.source.state}`);
      },
    });

    await vi.advanceTimersByTimeAsync(1000);
    expect(arrivedSources).toEqual(["mail:acc_work:ok"]);

    await vi.advanceTimersByTimeAsync(7000);
    const result = await searchPromise;

    expect(result.items.map((item) => item.id)).toEqual(["fast-mail"]);
    expect(result.sources).toEqual([
      expect.objectContaining({ id: "mail:acc_work", state: "ok", count: 1 }),
      expect.objectContaining({
        id: "chats",
        kind: "chats",
        state: "slow",
        count: 0,
        hasMore: false,
      }),
    ]);
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe("searchEverything — mail connection factory and busy mailboxes", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(listMcpEmailAccounts).mockResolvedValue([
      workAccount,
      homeAccount,
    ]);
    vi.mocked(resolveMcpEmailAccount).mockImplementation(
      async ({ emailAccountId }) =>
        emailAccountId === workAccount.id ? workAccount : homeAccount,
    );
  });

  it("uses the given mail connection factory instead of the default one", async () => {
    const workSearch = vi.fn().mockResolvedValue({ messages: [makeMessage()] });
    const homeSearch = vi.fn().mockResolvedValue({ messages: [] });
    const createProvider = vi.fn(
      async ({ emailAccountId }: { emailAccountId: string }) =>
        ({
          searchMessages:
            emailAccountId === workAccount.id ? workSearch : homeSearch,
        }) as never,
    );

    const result = await searchEverything({
      userId: "user_1",
      text: "harbor",
      sources: ["mail"],
      logger,
      createProvider,
    });

    expect(createProvider).toHaveBeenCalledTimes(2);
    expect(createEmailProvider).not.toHaveBeenCalled();
    expect(result.sources.map((source) => source.state)).toEqual(["ok", "ok"]);
  });

  it("reports a mailbox whose provider answers busy with its retry time, without blocking the other", async () => {
    const workSearch = vi.fn().mockRejectedValue(new MailboxBusyError(12));
    const homeSearch = vi.fn().mockResolvedValue({
      messages: [makeMessage({ id: "home-1", threadId: "home-thread" })],
    });
    const createProvider = vi.fn(
      async ({ emailAccountId }: { emailAccountId: string }) =>
        ({
          searchMessages:
            emailAccountId === workAccount.id ? workSearch : homeSearch,
        }) as never,
    );

    const result = await searchEverything({
      userId: "user_1",
      text: "harbor",
      sources: ["mail"],
      logger,
      createProvider,
    });

    const busy = result.sources.find((source) => source.id === "mail:acc_work");
    expect(busy).toMatchObject({
      state: "busy",
      count: 0,
      hasMore: false,
      retryAfterSeconds: 12,
    });
    expect(busy?.retryAt).toBeDefined();
    expect(
      result.sources.find((source) => source.id === "mail:acc_home"),
    ).toMatchObject({ state: "ok", count: 1 });
    expect(result.items).toHaveLength(1);
  });

  it("reports a mailbox busy when the factory itself refuses it", async () => {
    const createProvider = vi.fn(
      async ({ emailAccountId }: { emailAccountId: string }) => {
        if (emailAccountId === workAccount.id) throw new MailboxBusyError(7);
        return {
          searchMessages: vi.fn().mockResolvedValue({ messages: [] }),
        } as never;
      },
    );

    const result = await searchEverything({
      userId: "user_1",
      text: "harbor",
      sources: ["mail"],
      logger,
      createProvider,
    });

    expect(
      result.sources.find((source) => source.id === "mail:acc_work"),
    ).toMatchObject({ state: "busy", retryAfterSeconds: 7 });
    expect(
      result.sources.find((source) => source.id === "mail:acc_home"),
    ).toMatchObject({ state: "ok" });
  });
});

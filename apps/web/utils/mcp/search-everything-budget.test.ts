import { beforeEach, describe, expect, it, vi } from "vitest";
import { createTestLogger } from "@/__tests__/helpers";
import prisma from "@/utils/__mocks__/prisma";
import type { ParsedMessage } from "@/utils/types";

vi.mock("server-only", () => ({}));
vi.mock("@/utils/prisma");
vi.mock("@/utils/email/provider", () => ({ createEmailProvider: vi.fn() }));
vi.mock("@/utils/redis", () => ({ redis: { eval: vi.fn() } }));
vi.mock("@/utils/redis/email-provider-rate-limit", () => ({
  isEmailProviderRateLimitRedisConfigured: vi.fn(() => true),
  getEmailProviderRateLimitStateFromRedis: vi.fn().mockResolvedValue(null),
  setEmailProviderRateLimitStateInRedis: vi.fn(),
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
import { searchChatMessages } from "@/utils/messaging/chat-read/store";
import { redis } from "@/utils/redis";
import {
  getEmailProviderRateLimitStateFromRedis,
  isEmailProviderRateLimitRedisConfigured,
} from "@/utils/redis/email-provider-rate-limit";
import {
  type SearchSourceKind,
  searchEverything,
} from "@/utils/search/search-everything";
import { searchStorageFiles } from "@/utils/storage-ledger/search";
import { createMcpEmailProvider } from "./mailbox-budget";
import { searchEverythingForMcp } from "./search-everything-tool";

const logger = createTestLogger();

const workAccount = {
  id: "acc_work",
  email: "work@acme.example",
  name: "Work",
  provider: "google",
};
const personalAccount = {
  id: "acc_personal",
  email: "me@gmail.example",
  name: "Personal",
  provider: "google",
};
const homeAccount = {
  id: "acc_home",
  email: "home@outlook.example",
  name: "Home",
  provider: "microsoft",
};
const accounts = [workAccount, personalAccount, homeAccount];

function makeMessage(
  account: (typeof accounts)[number],
  overrides: Partial<ParsedMessage> = {},
): ParsedMessage {
  return {
    id: `${account.id}-msg`,
    threadId: `${account.id}-thread`,
    snippet: "Harbor lease renewal attached.",
    historyId: "",
    inline: [],
    subject: "Harbor lease",
    date: "2026-03-10T10:00:00.000Z",
    internalDate: String(Date.parse("2026-03-10T10:00:00.000Z")),
    labelIds: ["INBOX"],
    headers: {
      from: "Alice <alice@example.com>",
      to: account.email,
      subject: "Harbor lease",
      date: "2026-03-10T10:00:00.000Z",
      "message-id": `<${account.id}@example.com>`,
    },
    textPlain: "SECRET FULL BODY SHOULD NEVER APPEAR",
    textHtml: "<p>SECRET HTML BODY</p>",
    ...overrides,
  };
}

const searchSpies = new Map<string, ReturnType<typeof vi.fn>>();
const threadSpies = new Map<string, ReturnType<typeof vi.fn>>();

function stubProvider(
  account: (typeof accounts)[number],
  message: ParsedMessage,
) {
  const searchMessages = vi.fn().mockResolvedValue({ messages: [message] });
  const getThreadMessages = vi.fn().mockResolvedValue([]);
  searchSpies.set(account.id, searchMessages);
  threadSpies.set(account.id, getThreadMessages);
  return {
    name: account.provider,
    searchMessages,
    getThreadMessages,
  } as never;
}

// Models the admission Lua with the test clock so fake timers can refill it.
function mockBucketEval() {
  const buckets = new Map<string, { tokens: number; at: number }>();
  vi.mocked(redis.eval).mockImplementation((async (
    _script: string,
    keys: string[],
    args: string[],
  ) => {
    const key = keys[0]!;
    const cost = Number(args[0]);
    const capacity = Number(args[1]);
    const perMinute = Number(args[2]);
    const now = Date.now();
    const stored = buckets.get(key) ?? { tokens: capacity, at: now };
    const tokens = Math.min(
      capacity,
      stored.tokens + (Math.max(0, now - stored.at) * perMinute) / 60_000,
    );
    let wait = 0;
    if (cost > capacity) {
      if (tokens < capacity)
        wait = Math.ceil(((capacity - tokens) * 60_000) / perMinute);
    } else if (tokens < cost) {
      wait = Math.ceil(((cost - tokens) * 60_000) / perMinute);
    }
    if (wait > 0) return wait;
    buckets.set(key, { tokens: tokens - cost, at: now });
    return 0;
  }) as never);
}

beforeEach(() => {
  vi.clearAllMocks();
  searchSpies.clear();
  threadSpies.clear();
  vi.mocked(isEmailProviderRateLimitRedisConfigured).mockReturnValue(true);
  vi.mocked(redis.eval).mockResolvedValue(0);
  vi.mocked(getEmailProviderRateLimitStateFromRedis).mockResolvedValue(null);
  vi.mocked(listMcpEmailAccounts).mockResolvedValue(accounts);
  vi.mocked(resolveMcpEmailAccount).mockImplementation(
    async ({ userId, emailAccountId }) => {
      const match = accounts.find((account) => account.id === emailAccountId);
      if (userId !== "user_1" || !match) {
        throw new Error("Email account not found for the authenticated user.");
      }
      return match;
    },
  );
  const providerStubs = new Map(
    accounts.map((account) => [
      account.id,
      stubProvider(account, makeMessage(account)),
    ]),
  );
  vi.mocked(createEmailProvider).mockImplementation(
    async ({ emailAccountId }) => providerStubs.get(emailAccountId) as never,
  );
  prisma.chatReadConnection.findMany.mockResolvedValue([] as never);
  vi.mocked(searchChatMessages).mockResolvedValue([]);
  vi.mocked(searchStorageFiles).mockResolvedValue({
    files: [],
    nextCursor: undefined,
    sources: [],
  });
});

describe("search_everything mailbox budget", () => {
  it("charges 405 units for each Gmail mailbox and 2 requests for an Outlook one over three mailboxes", async () => {
    const result = await searchEverythingForMcp({
      userId: "user_1",
      text: "harbor lease",
      limit: 20,
      logger,
    });

    expect(redis.eval).toHaveBeenCalledTimes(3);
    expect(redis.eval).toHaveBeenCalledWith(
      expect.any(String),
      ["mcp-mailbox-budget:google:acc_work"],
      ["405", "4000", "4000"],
    );
    expect(redis.eval).toHaveBeenCalledWith(
      expect.any(String),
      ["mcp-mailbox-budget:google:acc_personal"],
      ["405", "4000", "4000"],
    );
    expect(redis.eval).toHaveBeenCalledWith(
      expect.any(String),
      ["mcp-mailbox-budget:microsoft:acc_home"],
      ["2", "300", "300"],
    );
    for (const account of accounts) {
      expect(searchSpies.get(account.id)).toHaveBeenCalledWith(
        expect.objectContaining({ format: "metadata", maxResults: 20 }),
      );
    }
    expect(
      result.sources
        .filter((source) => source.kind === "mail")
        .every((source) => source.state === "ok"),
    ).toBe(true);
    expect(JSON.stringify(result)).not.toContain("SECRET FULL BODY");
  });

  it("reports one mailbox without budget as busy with its retry time while the other mailboxes, chats and files answer in full", async () => {
    vi.mocked(redis.eval).mockImplementation((async (
      _script: string,
      keys: string[],
    ) =>
      keys[0] === "mcp-mailbox-budget:google:acc_work" ? 30_000 : 0) as never);
    prisma.chatReadConnection.findMany.mockResolvedValue([
      {
        id: "conn_slack",
        emailAccountId: workAccount.id,
        provider: "SLACK",
        isConnected: true,
        workspaceName: "Acme",
      },
    ] as never);
    vi.mocked(searchChatMessages).mockResolvedValue([
      {
        id: "chat-1",
        connectionId: "conn_slack",
        providerMessageId: "ts-1",
        senderId: "U1",
        senderName: "Alice",
        sentAt: new Date("2026-03-12T08:00:00.000Z"),
        text: "Harbor lease signed",
        permalink: "https://acme.slack.com/archives/C1/p1",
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
          name: "Harbor-Lease.pdf",
          source: "google",
          sourceLabel: "Google Drive",
          spaceId: null,
          spaceName: null,
          mimeType: "application/pdf",
          folder: "/Contracts",
          sizeBytes: 1000,
          modifiedAt: new Date("2026-03-11T09:00:00.000Z"),
          link: "https://drive.google.com/file/d/file-1/view",
          openUrl: "https://drive.google.com/file/d/file-1/view",
          fileId: "file-1",
          owner: null,
          sourceSenderName: null,
          sourceMessageId: null,
        },
      ],
      nextCursor: undefined,
      sources: [],
    });

    const result = await searchEverythingForMcp({
      userId: "user_1",
      text: "harbor lease",
      limit: 20,
      logger,
    });

    const busy = result.sources.find((source) => source.id === "mail:acc_work");
    expect(busy).toMatchObject({
      state: "busy",
      count: 0,
      hasMore: false,
      retryAfterSeconds: 30,
    });
    expect(busy?.retryAt).toBeDefined();
    expect(searchSpies.get(workAccount.id)).not.toHaveBeenCalled();

    expect(
      result.sources.find((source) => source.id === "mail:acc_personal"),
    ).toMatchObject({ state: "ok", count: 1 });
    expect(
      result.sources.find((source) => source.id === "mail:acc_home"),
    ).toMatchObject({ state: "ok", count: 1 });
    expect(
      result.sources.find((source) => source.kind === "chats"),
    ).toMatchObject({ state: "ok", count: 1 });
    expect(
      result.sources.find((source) => source.kind === "files"),
    ).toMatchObject({ state: "ok", count: 1 });
    expect(result.items.map((item) => item.kind).sort()).toEqual([
      "chat",
      "email",
      "email",
      "file",
    ]);
  });

  it("reports a 3-second budget wait as busy at once, while another AI tool on the same mailbox waits it out and succeeds", async () => {
    vi.useFakeTimers();
    try {
      vi.mocked(listMcpEmailAccounts).mockResolvedValue([workAccount]);
      vi.mocked(redis.eval).mockResolvedValueOnce(3000).mockResolvedValue(0);

      const result = await searchEverythingForMcp({
        userId: "user_1",
        text: "harbor",
        sources: ["mail"],
        limit: 20,
        logger,
      });

      expect(result.sources[0]).toMatchObject({
        id: "mail:acc_work",
        state: "busy",
        retryAfterSeconds: 3,
      });
      expect(searchSpies.get(workAccount.id)).not.toHaveBeenCalled();
      expect(vi.getTimerCount()).toBe(0);

      vi.mocked(redis.eval).mockResolvedValueOnce(3000).mockResolvedValue(0);
      const otherTool = await createMcpEmailProvider({
        emailAccountId: workAccount.id,
        provider: "google",
        logger,
      });
      const call = otherTool.getThreadMessages("thread-1");
      await vi.advanceTimersByTimeAsync(3000);
      await expect(call).resolves.toEqual([]);
      expect(threadSpies.get(workAccount.id)).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("lets nine searches of one Gmail mailbox pass and reports the tenth busy, with the clock standing still", async () => {
    vi.useFakeTimers();
    try {
      vi.mocked(listMcpEmailAccounts).mockResolvedValue([workAccount]);
      mockBucketEval();
      const input = {
        userId: "user_1",
        text: "harbor",
        sources: ["mail"] as SearchSourceKind[],
        limit: 20,
        logger,
      };

      for (let i = 0; i < 9; i++) {
        const result = await searchEverythingForMcp(input);
        expect(result.sources[0]).toMatchObject({ state: "ok", count: 1 });
      }
      expect(searchSpies.get(workAccount.id)).toHaveBeenCalledTimes(9);

      const tenth = await searchEverythingForMcp(input);
      expect(tenth.sources[0]).toMatchObject({ state: "busy", count: 0 });
      expect(tenth.sources[0]?.retryAfterSeconds).toBeGreaterThanOrEqual(1);
      expect(searchSpies.get(workAccount.id)).toHaveBeenCalledTimes(9);
      expect(tenth.items).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps one item for the same mail in two mailboxes", async () => {
    vi.mocked(createEmailProvider).mockImplementation(
      async ({ emailAccountId }) => {
        const account = accounts.find((item) => item.id === emailAccountId)!;
        const message =
          account.id === homeAccount.id
            ? makeMessage(account)
            : makeMessage(account, {
                headers: {
                  from: "Alice <alice@example.com>",
                  to: account.email,
                  subject: "Harbor lease",
                  date: "2026-03-10T10:00:00.000Z",
                  "message-id": "<shared-lease@example.com>",
                },
              });
        return stubProvider(account, message);
      },
    );

    const result = await searchEverythingForMcp({
      userId: "user_1",
      text: "harbor lease",
      sources: ["mail"],
      limit: 20,
      logger,
    });

    const shared = result.items.find((item) =>
      item.accounts.includes(workAccount.email),
    );
    expect(shared?.accounts).toEqual([
      workAccount.email,
      personalAccount.email,
    ]);
    expect(shared?.open.kind).toBe("email");
    if (shared?.open.kind === "email") {
      expect(shared.open.locations).toHaveLength(2);
    }
    expect(result.items).toHaveLength(2);
  });

  it("answers field for field the same as the unbudgeted website search for the same fixtures", async () => {
    const input = {
      userId: "user_1",
      text: "harbor lease",
      limit: 20,
      logger,
    };

    const website = await searchEverything(input);
    const tool = await searchEverythingForMcp(input);

    expect(tool.items).toEqual(website.items);
    expect(tool.sources).toEqual(website.sources);
    expect(tool.totals).toEqual(website.totals);
  });
});

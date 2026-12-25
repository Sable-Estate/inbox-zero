import type { gmail_v1 } from "@googleapis/gmail";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createTestLogger } from "@/__tests__/helpers";
import prisma from "@/utils/__mocks__/prisma";
import { GmailProvider } from "@/utils/email/google";
import { OutlookProvider } from "@/utils/email/microsoft";
import type { OutlookClient } from "@/utils/outlook/client";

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
vi.mock("@/utils/outlook/oauth", () => ({
  isMicrosoftEmulationEnabled: vi.fn(() => false),
}));

import { createEmailProvider } from "@/utils/email/provider";
import {
  listMcpEmailAccounts,
  resolveMcpEmailAccount,
} from "@/utils/mcp/account-selection";
import { searchChatMessages } from "@/utils/messaging/chat-read/store";
import { searchStorageFiles } from "@/utils/storage-ledger/search";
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

function makeGmailBatchResponse(
  parts: Array<Record<string, unknown>>,
): Response {
  const body = `${parts
    .map(
      (part) =>
        `--resp_boundary\r\nContent-Type: application/http\r\n\r\nHTTP/1.1 200 OK\r\nContent-Type: application/json\r\n\r\n${JSON.stringify(part)}`,
    )
    .join("\r\n")}\r\n--resp_boundary--`;
  return new Response(body, {
    headers: { "Content-Type": "multipart/mixed; boundary=resp_boundary" },
  });
}

describe("searchEverything cancellation and 8-second cutoff", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers();
    vi.mocked(listMcpEmailAccounts).mockResolvedValue([gmailAccount]);
    vi.mocked(resolveMcpEmailAccount).mockResolvedValue(gmailAccount);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("stops Gmail retries and batch fetches after 8 seconds with no further provider calls", async () => {
    const serverError = Object.assign(new Error("503 Service Unavailable"), {
      status: 503,
    });
    const listSignals: Array<AbortSignal | undefined> = [];
    const gmailList = vi
      .fn()
      .mockImplementationOnce(
        async (_params: unknown, opts?: { signal?: AbortSignal }) => {
          listSignals.push(opts?.signal);
          throw serverError;
        },
      )
      .mockImplementationOnce(
        async (_params: unknown, opts?: { signal?: AbortSignal }) => {
          listSignals.push(opts?.signal);
          return {
            data: {
              messages: [
                { id: "m1", threadId: "t1" },
                { id: "m2", threadId: "t2" },
              ],
            },
          };
        },
      );

    const fetchSignals: Array<AbortSignal | undefined> = [];
    const fetchMock = vi.fn(
      async (_url: unknown, init?: { signal?: AbortSignal }) => {
        fetchSignals.push(init?.signal);
        return makeGmailBatchResponse([
          {
            error: {
              code: 500,
              message: "Internal Server Error",
              errors: [{ reason: "backendError" }],
              status: "INTERNAL",
            },
          },
          {
            error: {
              code: 500,
              message: "Internal Server Error",
              errors: [{ reason: "backendError" }],
              status: "INTERNAL",
            },
          },
        ]);
      },
    );
    vi.stubGlobal("fetch", fetchMock);
    vi.spyOn(Math, "random").mockReturnValue(0.5);

    const gmailProvider = new GmailProvider(
      {
        context: {
          _options: {
            auth: { credentials: { access_token: "test-token" } },
          },
        },
        users: { messages: { list: gmailList } },
      } as unknown as gmail_v1.Gmail,
      logger,
      gmailAccount.id,
    );
    vi.mocked(createEmailProvider).mockResolvedValue(gmailProvider);

    const searchPromise = searchEverything({
      userId: "user_1",
      text: "harbor",
      sources: ["mail"],
      logger,
    });

    // Advance past the 8s timeout; list retried once at 5s+1s=6s, then batch started and hit 500 retry sleep.
    await vi.advanceTimersByTimeAsync(8000);
    const result = await searchPromise;

    expect(result.sources[0]?.state).toBe("slow");
    expect(listSignals[0]).toBeInstanceOf(AbortSignal);
    expect(listSignals[0]?.aborted).toBe(true);

    const listCallsAt8s = gmailList.mock.calls.length;
    const fetchCallsAt8s = fetchMock.mock.calls.length;
    expect(listCallsAt8s).toBe(2);
    expect(fetchCallsAt8s).toBeGreaterThanOrEqual(1);
    expect(fetchSignals[0]).toBeInstanceOf(AbortSignal);
    expect(fetchSignals[0]?.aborted).toBe(true);

    // Advance far beyond any retry backoff — zero additional provider calls may start.
    await vi.advanceTimersByTimeAsync(120_000);
    expect(gmailList).toHaveBeenCalledTimes(listCallsAt8s);
    expect(fetchMock).toHaveBeenCalledTimes(fetchCallsAt8s);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("stops Gmail batch chunks and retries immediately after an explicit abort", async () => {
    const controller = new AbortController();
    const messageIds = Array.from({ length: 30 }, (_, index) => ({
      id: `m${index + 1}`,
      threadId: `t${index + 1}`,
    }));
    const gmailList = vi.fn().mockResolvedValue({
      data: { messages: messageIds },
    });

    const fetchMock = vi.fn(
      async (_url: unknown, init?: { signal?: AbortSignal }) => {
        expect(init?.signal).toBeInstanceOf(AbortSignal);
        controller.abort();
        return makeGmailBatchResponse(
          messageIds.slice(0, 25).map((m) => ({
            id: m.id,
            threadId: m.threadId,
            payload: { headers: [] },
          })),
        );
      },
    );
    vi.stubGlobal("fetch", fetchMock);

    const gmailProvider = new GmailProvider(
      {
        context: {
          _options: {
            auth: { credentials: { access_token: "test-token" } },
          },
        },
        users: { messages: { list: gmailList } },
      } as unknown as gmail_v1.Gmail,
      logger,
      gmailAccount.id,
    );
    vi.mocked(createEmailProvider).mockResolvedValue(gmailProvider);

    await expect(
      searchEverything({
        userId: "user_1",
        text: "harbor",
        sources: ["mail"],
        signal: controller.signal,
        logger,
      }),
    ).rejects.toThrow();

    // First chunk of 25 ran and aborted; second chunk of 5 must never start.
    await vi.advanceTimersByTimeAsync(60_000);
    expect(gmailList).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("stops Outlook retries and follow-up ID translation after abort and after 8 seconds", async () => {
    vi.mocked(listMcpEmailAccounts).mockResolvedValue([outlookAccount]);
    vi.mocked(resolveMcpEmailAccount).mockResolvedValue(outlookAccount);

    const observedSignals: Array<AbortSignal | undefined> = [];
    const getMock = vi
      .fn()
      .mockRejectedValue(
        Object.assign(new Error("Service unavailable"), { statusCode: 503 }),
      );
    const postMock = vi.fn().mockResolvedValue({ value: [] });
    const createRequest = () => {
      const req = {
        select: vi.fn(),
        expand: vi.fn(),
        top: vi.fn(),
        search: vi.fn(),
        filter: vi.fn(),
        orderby: vi.fn(),
        options: vi.fn((opts?: { signal?: AbortSignal }) => {
          observedSignals.push(opts?.signal);
          return req;
        }),
        get: getMock,
        post: postMock,
      };
      req.select.mockReturnValue(req);
      req.expand.mockReturnValue(req);
      req.top.mockReturnValue(req);
      req.search.mockReturnValue(req);
      req.filter.mockReturnValue(req);
      req.orderby.mockReturnValue(req);
      return req;
    };

    const outlookClient = {
      getClient: () => ({ api: vi.fn(() => createRequest()) }),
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
    vi.mocked(createEmailProvider).mockResolvedValue(
      new OutlookProvider(outlookClient, logger),
    );

    const controller = new AbortController();
    const promise = searchEverything({
      userId: "user_1",
      text: "harbor",
      sources: ["mail"],
      signal: controller.signal,
      logger,
    });

    // First attempt fails with 503 (5s backoff); abort at 1s before retry fires.
    await vi.advanceTimersByTimeAsync(1000);
    expect(getMock).toHaveBeenCalledTimes(1);
    expect(observedSignals[0]).toBeInstanceOf(AbortSignal);
    controller.abort();

    await expect(promise).rejects.toThrow();

    await vi.advanceTimersByTimeAsync(120_000);
    expect(getMock).toHaveBeenCalledTimes(1);
    expect(postMock).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);

    // Also verify the 8-second source cutoff stops Outlook retries with no further calls.
    getMock.mockClear();
    const timedPromise = searchEverything({
      userId: "user_1",
      text: "harbor",
      sources: ["mail"],
      logger,
    });
    await vi.advanceTimersByTimeAsync(8000);
    const timedResult = await timedPromise;
    expect(timedResult.sources[0]?.state).toBe("slow");
    const callsAt8s = getMock.mock.calls.length;
    expect(callsAt8s).toBeGreaterThanOrEqual(1);

    await vi.advanceTimersByTimeAsync(120_000);
    expect(getMock).toHaveBeenCalledTimes(callsAt8s);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("does not start Outlook translateExchangeIds after an abort", async () => {
    vi.mocked(listMcpEmailAccounts).mockResolvedValue([outlookAccount]);
    vi.mocked(resolveMcpEmailAccount).mockResolvedValue(outlookAccount);

    const controller = new AbortController();
    const postMock = vi.fn().mockResolvedValue({ value: [] });
    const getMock = vi.fn(async () => {
      controller.abort();
      return { value: [{ id: "mutable-1", subject: "Harbor" }] };
    });
    const createRequest = () => {
      const req = {
        select: vi.fn(),
        expand: vi.fn(),
        top: vi.fn(),
        search: vi.fn(),
        filter: vi.fn(),
        orderby: vi.fn(),
        options: vi.fn(),
        get: getMock,
        post: postMock,
      };
      req.select.mockReturnValue(req);
      req.expand.mockReturnValue(req);
      req.top.mockReturnValue(req);
      req.search.mockReturnValue(req);
      req.filter.mockReturnValue(req);
      req.orderby.mockReturnValue(req);
      req.options.mockReturnValue(req);
      return req;
    };

    const outlookClient = {
      getClient: () => ({ api: vi.fn(() => createRequest()) }),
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
    vi.mocked(createEmailProvider).mockResolvedValue(
      new OutlookProvider(outlookClient, logger),
    );

    await expect(
      searchEverything({
        userId: "user_1",
        text: "harbor",
        sources: ["mail"],
        signal: controller.signal,
        logger,
      }),
    ).rejects.toThrow();

    expect(getMock).toHaveBeenCalledTimes(1);
    expect(postMock).not.toHaveBeenCalled();
  });

  it("stops chat and file database queries once the signal is aborted", async () => {
    const chatController = new AbortController();
    prisma.chatReadConnection.findMany.mockImplementationOnce((async () => {
      chatController.abort();
      return [{ id: "conn_1", provider: "SLACK" }];
    }) as never);

    await expect(
      searchChatMessages({
        emailAccountId: gmailAccount.id,
        text: "harbor",
        signal: chatController.signal,
      }),
    ).rejects.toThrow();
    expect(prisma.chatReadMessage.findMany).not.toHaveBeenCalled();

    const fileController = new AbortController();
    prisma.emailMessage.findMany.mockImplementationOnce((async () => {
      fileController.abort();
      return [{ messageId: "msg-1" }];
    }) as never);

    await expect(
      searchStorageFiles({
        userId: "user_1",
        filters: { senderEmail: "alice@example.com", limit: 10 },
        signal: fileController.signal,
      }),
    ).rejects.toThrow();
    expect(prisma.storageFile.findMany).not.toHaveBeenCalled();
  });
});

import { beforeEach, describe, expect, it, vi } from "vitest";
import { createEmailProvider } from "@/utils/email/provider";
import { flushLoggerSafely } from "@/utils/logger-flush";
import { getGmailClientForEmail } from "@/utils/email-account-client";
import {
  assertProviderNotRateLimited,
  isProviderRateLimitErrorRecorded,
  recordProviderRateLimitFromError,
} from "@/utils/email/rate-limit";
import { recordEmailAccountProviderIssue } from "@/utils/email/provider-health";

const {
  gmailGetMessageMock,
  gmailSearchMessagesMock,
  gmailGetThreadMessagesMock,
  gmailGetAttachmentMock,
  gmailGetAttachmentStreamMock,
  outlookSearchMessagesMock,
  outlookGetThreadMessagesMock,
  outlookGetAttachmentMock,
  outlookGetAttachmentStreamMock,
  providerToken,
} = vi.hoisted(() => ({
  providerToken: { value: "access-token", error: null as Error | null },
  gmailGetMessageMock: vi.fn(),
  gmailSearchMessagesMock: vi.fn(),
  gmailGetThreadMessagesMock: vi.fn(),
  gmailGetAttachmentMock: vi.fn(),
  gmailGetAttachmentStreamMock: vi.fn(),
  outlookSearchMessagesMock: vi.fn(),
  outlookGetThreadMessagesMock: vi.fn(),
  outlookGetAttachmentMock: vi.fn(),
  outlookGetAttachmentStreamMock: vi.fn(),
}));

vi.mock("@/utils/email-account-client", () => ({
  getGmailClientForEmail: vi.fn(),
  getOutlookClientForEmail: vi.fn(),
}));

vi.mock("@/utils/email/rate-limit", () => ({
  assertProviderNotRateLimited: vi.fn(),
  recordProviderRateLimitFromError: vi.fn(),
  isProviderRateLimitErrorRecorded: vi.fn(() => false),
}));

vi.mock("@/utils/logger-flush", () => ({
  flushLoggerSafely: vi.fn(),
}));

vi.mock("@/utils/email/provider-health", () => ({
  recordEmailAccountProviderIssue: vi.fn(),
}));

vi.mock("@/utils/email/google", () => ({
  GmailProvider: class {
    readonly name = "google";

    getAccessToken() {
      if (providerToken.error) throw providerToken.error;
      return providerToken.value;
    }

    searchMessages(...args: unknown[]) {
      return gmailSearchMessagesMock(...args);
    }

    getMessage(...args: unknown[]) {
      return gmailGetMessageMock(...args);
    }

    getThreadMessages(...args: unknown[]) {
      return gmailGetThreadMessagesMock(...args);
    }

    getAttachment(...args: unknown[]) {
      return gmailGetAttachmentMock(...args);
    }

    getAttachmentStream(...args: unknown[]) {
      return gmailGetAttachmentStreamMock(...args);
    }
  },
}));

vi.mock("@/utils/email/microsoft", () => ({
  OutlookProvider: class {
    readonly name = "microsoft";

    getAccessToken() {
      return providerToken.value;
    }

    searchMessages(...args: unknown[]) {
      return outlookSearchMessagesMock(...args);
    }

    getThreadMessages(...args: unknown[]) {
      return outlookGetThreadMessagesMock(...args);
    }

    getAttachment(...args: unknown[]) {
      return outlookGetAttachmentMock(...args);
    }

    getAttachmentStream(...args: unknown[]) {
      return outlookGetAttachmentStreamMock(...args);
    }
  },
}));

describe("createEmailProvider", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    providerToken.value = "access-token";
    providerToken.error = null;
    vi.mocked(assertProviderNotRateLimited).mockResolvedValue(undefined);
    vi.mocked(getGmailClientForEmail).mockResolvedValue({} as any);
    vi.mocked(flushLoggerSafely).mockResolvedValue(undefined);
    vi.mocked(recordEmailAccountProviderIssue).mockResolvedValue(undefined);
    gmailGetMessageMock.mockResolvedValue({});
    gmailSearchMessagesMock.mockResolvedValue({ messages: [] });
    gmailGetThreadMessagesMock.mockResolvedValue([]);
    gmailGetAttachmentMock.mockResolvedValue({ data: "", size: 0 });
    gmailGetAttachmentStreamMock.mockResolvedValue(
      new ReadableStream<Uint8Array>({
        start(controller) {
          controller.close();
        },
      }),
    );
    outlookSearchMessagesMock.mockResolvedValue({ messages: [] });
    outlookGetThreadMessagesMock.mockResolvedValue([]);
    outlookGetAttachmentMock.mockResolvedValue({ data: "", size: 0 });
    outlookGetAttachmentStreamMock.mockResolvedValue(
      new ReadableStream<Uint8Array>({
        start(controller) {
          controller.close();
        },
      }),
    );
    vi.mocked(isProviderRateLimitErrorRecorded).mockReturnValue(false);
    vi.mocked(recordProviderRateLimitFromError).mockResolvedValue(null);
  });

  it("reuses a provided gmailClient without calling getGmailClientForEmail", async () => {
    const logger = createMockLogger();
    const providedClient = { users: {} } as any;
    const provider = await createEmailProvider({
      emailAccountId: "email-account-1",
      provider: "google",
      logger,
      gmailClient: providedClient,
    });
    expect(provider.name).toBe("google");
    expect(getGmailClientForEmail).not.toHaveBeenCalled();
  });

  it("allows provider requests to proceed when a cached access token is unavailable", async () => {
    const logger = createMockLogger();
    const provider = await createEmailProvider({
      emailAccountId: "email-account-1",
      provider: "google",
      logger,
    });
    providerToken.error = new Error("No access token");
    await expect(
      provider.searchMessages({ query: "in:inbox" }),
    ).resolves.toEqual({ messages: [] });
    expect(gmailSearchMessagesMock).toHaveBeenCalledOnce();
  });

  it("records the token used before an operation even if the client token changes", async () => {
    const logger = createMockLogger();
    gmailSearchMessagesMock.mockImplementationOnce(async () => {
      providerToken.value = "new-access-token";
      throw new Error("invalid_grant");
    });
    const provider = await createEmailProvider({
      emailAccountId: "email-account-1",
      provider: "google",
      logger,
    });
    await expect(
      provider.searchMessages({ query: "in:inbox" }),
    ).rejects.toThrow("invalid_grant");
    expect(recordEmailAccountProviderIssue).toHaveBeenCalledWith(
      expect.objectContaining({ failedAccessToken: "access-token" }),
    );
  });

  it("logs and flushes provider creation failures", async () => {
    const logger = createMockLogger();
    vi.mocked(getGmailClientForEmail).mockRejectedValueOnce(
      new Error("token refresh failed"),
    );

    await expect(
      createEmailProvider({
        emailAccountId: "email-account-1",
        provider: "google",
        logger,
      }),
    ).rejects.toThrow("token refresh failed");

    expect(logger.warn).toHaveBeenCalledWith(
      "Failed to create email provider",
      expect.objectContaining({
        provider: "google",
        source: "create-email-provider",
        error: expect.any(Error),
      }),
    );
    expect(flushLoggerSafely).toHaveBeenCalledWith(
      logger,
      expect.objectContaining({
        action: "createEmailProvider",
        flushReason: "provider-create-error",
        provider: "google",
      }),
    );
    expect(recordEmailAccountProviderIssue).toHaveBeenCalledWith({
      emailAccountId: "email-account-1",
      provider: "google",
      error: expect.any(Error),
      logger,
      operation: "createEmailProvider",
    });
  });

  it("preserves provider creation failures when flushing logs fails", async () => {
    const logger = createMockLogger();
    vi.mocked(getGmailClientForEmail).mockRejectedValueOnce(
      new Error("token refresh failed"),
    );
    vi.mocked(flushLoggerSafely).mockRejectedValueOnce(
      new Error("flush failed"),
    );

    await expect(
      createEmailProvider({
        emailAccountId: "email-account-1",
        provider: "google",
        logger,
      }),
    ).rejects.toThrow("token refresh failed");

    expect(logger.warn).toHaveBeenCalledWith(
      "Failed to flush provider creation failure log",
      expect.objectContaining({
        provider: "google",
        source: "create-email-provider",
        error: expect.any(Error),
      }),
    );
    expect(recordEmailAccountProviderIssue).toHaveBeenCalledWith({
      emailAccountId: "email-account-1",
      provider: "google",
      error: expect.any(Error),
      logger,
      operation: "createEmailProvider",
    });
  });

  it("logs and flushes provider operation failures without changing sync methods", async () => {
    const logger = createMockLogger();
    gmailSearchMessagesMock.mockRejectedValueOnce(
      new Error("provider request failed"),
    );

    const provider = await createEmailProvider({
      emailAccountId: "email-account-1",
      provider: "google",
      logger,
    });

    expect(provider.getAccessToken()).toBe("access-token");
    await expect(
      provider.searchMessages({ query: "in:inbox" }),
    ).rejects.toThrow("provider request failed");

    expect(logger.warn).toHaveBeenCalledWith(
      "Email provider operation failed",
      expect.objectContaining({
        emailAccountId: "email-account-1",
        provider: "google",
        operation: "searchMessages",
        error: expect.any(Error),
      }),
    );
    expect(flushLoggerSafely).toHaveBeenCalledWith(
      logger,
      expect.objectContaining({
        action: "emailProvider",
        flushReason: "provider-operation-error",
        provider: "google",
        operation: "searchMessages",
      }),
    );
    expect(recordEmailAccountProviderIssue).toHaveBeenCalledWith({
      emailAccountId: "email-account-1",
      provider: "google",
      error: expect.any(Error),
      logger,
      operation: "searchMessages",
      failedAccessToken: "access-token",
    });
  });

  it("preserves async provider operation failures when flushing logs fails", async () => {
    const logger = createMockLogger();
    gmailSearchMessagesMock.mockRejectedValueOnce(
      new Error("provider request failed"),
    );
    vi.mocked(flushLoggerSafely).mockRejectedValueOnce(
      new Error("flush failed"),
    );

    const provider = await createEmailProvider({
      emailAccountId: "email-account-1",
      provider: "google",
      logger,
    });

    await expect(
      provider.searchMessages({ query: "in:inbox" }),
    ).rejects.toThrow("provider request failed");

    expect(logger.warn).toHaveBeenCalledWith(
      "Failed to log provider operation failure",
      expect.objectContaining({
        emailAccountId: "email-account-1",
        provider: "google",
        operation: "searchMessages",
        error: expect.any(Error),
      }),
    );
  });

  it("flushes provider operation failures when recording the account issue fails", async () => {
    const logger = createMockLogger();
    gmailSearchMessagesMock.mockRejectedValueOnce(
      new Error("provider request failed"),
    );
    vi.mocked(recordEmailAccountProviderIssue).mockRejectedValueOnce(
      new Error("record failed"),
    );

    const provider = await createEmailProvider({
      emailAccountId: "email-account-1",
      provider: "google",
      logger,
    });

    await expect(
      provider.searchMessages({ query: "in:inbox" }),
    ).rejects.toThrow("provider request failed");

    expect(logger.warn).toHaveBeenCalledWith(
      "Failed to record provider issue",
      expect.objectContaining({
        emailAccountId: "email-account-1",
        provider: "google",
        operation: "searchMessages",
        error: expect.any(Error),
      }),
    );
    expect(flushLoggerSafely).toHaveBeenCalledWith(
      logger,
      expect.objectContaining({
        action: "emailProvider",
        flushReason: "provider-operation-error",
        provider: "google",
        operation: "searchMessages",
      }),
    );
  });

  it("logs and flushes sync provider operation failures without changing thrown errors", async () => {
    const logger = createMockLogger();
    gmailGetMessageMock.mockImplementationOnce(() => {
      throw new Error("provider sync failed");
    });

    const provider = await createEmailProvider({
      emailAccountId: "email-account-1",
      provider: "google",
      logger,
    });

    expect(() => provider.getMessage("message-1")).toThrow(
      "provider sync failed",
    );
    await vi.waitFor(() => {
      expect(flushLoggerSafely).toHaveBeenCalledWith(
        logger,
        expect.objectContaining({
          action: "emailProvider",
          flushReason: "provider-operation-error",
          provider: "google",
          operation: "getMessage",
        }),
      );
    });
  });
});

describe("provider rate-limit recording", () => {
  const gmail429 = Object.assign(new Error("Rate limit exceeded"), {
    status: 429,
    response: { headers: { "retry-after": "30" } },
  });
  const outlook429 = Object.assign(new Error("Too many requests"), {
    statusCode: 429,
    code: "TooManyRequests",
  });

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(assertProviderNotRateLimited).mockResolvedValue(undefined);
    vi.mocked(getGmailClientForEmail).mockResolvedValue({} as never);
    vi.mocked(flushLoggerSafely).mockResolvedValue(undefined);
    vi.mocked(recordEmailAccountProviderIssue).mockResolvedValue(undefined);
    vi.mocked(isProviderRateLimitErrorRecorded).mockReturnValue(false);
    vi.mocked(recordProviderRateLimitFromError).mockResolvedValue(null);
    gmailSearchMessagesMock.mockResolvedValue({ messages: [] });
    outlookSearchMessagesMock.mockResolvedValue({ messages: [] });
  });

  function createProvider(
    provider: "google" | "microsoft",
    emailAccountId = "email-account-1",
  ) {
    return createEmailProvider({
      emailAccountId,
      provider,
      logger: createMockLogger(),
    });
  }

  function callMethod(
    provider: Awaited<ReturnType<typeof createEmailProvider>>,
    method: "searchMessages" | "getThreadMessages" | "getAttachment",
  ) {
    if (method === "searchMessages")
      return provider.searchMessages({ query: "test" });
    if (method === "getThreadMessages")
      return provider.getThreadMessages("thread-1");
    return provider.getAttachment("message-1", "attachment-1");
  }

  it.each([
    ["searchMessages", gmailSearchMessagesMock],
    ["getThreadMessages", gmailGetThreadMessagesMock],
    ["getAttachment", gmailGetAttachmentMock],
  ] as const)("records a Gmail 429 from %s once and passes the error on", async (method, mock) => {
    mock.mockRejectedValueOnce(gmail429);
    const provider = await createProvider("google");

    await expect(callMethod(provider, method)).rejects.toBe(gmail429);

    expect(recordProviderRateLimitFromError).toHaveBeenCalledTimes(1);
    expect(recordProviderRateLimitFromError).toHaveBeenCalledWith(
      expect.objectContaining({
        error: gmail429,
        emailAccountId: "email-account-1",
        provider: "google",
      }),
    );
  });

  it.each([
    ["searchMessages", outlookSearchMessagesMock],
    ["getThreadMessages", outlookGetThreadMessagesMock],
    ["getAttachment", outlookGetAttachmentMock],
  ] as const)("records an Outlook 429 from %s once and passes the error on", async (method, mock) => {
    mock.mockRejectedValueOnce(outlook429);
    const provider = await createProvider("microsoft");

    await expect(callMethod(provider, method)).rejects.toBe(outlook429);

    expect(recordProviderRateLimitFromError).toHaveBeenCalledTimes(1);
    expect(recordProviderRateLimitFromError).toHaveBeenCalledWith(
      expect.objectContaining({
        error: outlook429,
        emailAccountId: "email-account-1",
        provider: "microsoft",
      }),
    );
  });

  it("does not record a 429 that rate-limit tracking already recorded", async () => {
    vi.mocked(isProviderRateLimitErrorRecorded).mockReturnValue(true);
    gmailSearchMessagesMock.mockRejectedValueOnce(gmail429);
    const provider = await createProvider("google");

    await expect(provider.searchMessages({ query: "test" })).rejects.toBe(
      gmail429,
    );

    expect(recordProviderRateLimitFromError).not.toHaveBeenCalled();
  });

  it("does not record failures that are not rate limits", async () => {
    const error = new Error("invalid_grant");
    gmailSearchMessagesMock.mockRejectedValueOnce(error);
    const provider = await createProvider("google");

    await expect(provider.searchMessages({ query: "test" })).rejects.toBe(
      error,
    );

    expect(recordProviderRateLimitFromError).not.toHaveBeenCalled();
  });

  it("records only for the mailbox whose call was throttled", async () => {
    gmailSearchMessagesMock.mockRejectedValueOnce(gmail429);
    const throttled = await createProvider("google", "email-account-1");
    const other = await createProvider("google", "email-account-2");

    await expect(throttled.searchMessages({ query: "test" })).rejects.toBe(
      gmail429,
    );
    await expect(other.searchMessages({ query: "test" })).resolves.toEqual({
      messages: [],
    });

    expect(recordProviderRateLimitFromError).toHaveBeenCalledTimes(1);
    expect(recordProviderRateLimitFromError).toHaveBeenCalledWith(
      expect.objectContaining({ emailAccountId: "email-account-1" }),
    );
  });

  it.each([
    ["google", gmailGetAttachmentStreamMock, gmail429],
    ["microsoft", outlookGetAttachmentStreamMock, outlook429],
  ] as const)("records a %s attachment stream error mid-stream and passes it on", async (providerName, mock, error) => {
    let pulls = 0;
    mock.mockResolvedValueOnce(
      new ReadableStream<Uint8Array>({
        pull(controller) {
          pulls++;
          if (pulls === 1) controller.enqueue(new Uint8Array([1, 2, 3]));
          else controller.error(error);
        },
      }),
    );
    const provider = await createProvider(providerName);

    const stream = await provider.getAttachmentStream(
      "message-1",
      "attachment-1",
    );
    const reader = stream.getReader();
    await expect(reader.read()).resolves.toEqual({
      done: false,
      value: new Uint8Array([1, 2, 3]),
    });
    await expect(reader.read()).rejects.toBe(error);

    expect(recordProviderRateLimitFromError).toHaveBeenCalledTimes(1);
    expect(recordProviderRateLimitFromError).toHaveBeenCalledWith(
      expect.objectContaining({ error, provider: providerName }),
    );
  });

  it("records a rejected attachment stream request and passes the error on", async () => {
    outlookGetAttachmentStreamMock.mockRejectedValueOnce(outlook429);
    const provider = await createProvider("microsoft");

    await expect(
      provider.getAttachmentStream("message-1", "attachment-1"),
    ).rejects.toBe(outlook429);

    expect(recordProviderRateLimitFromError).toHaveBeenCalledTimes(1);
  });

  it("passes a good attachment stream through byte for byte", async () => {
    const chunks = [new Uint8Array([1, 2]), new Uint8Array([3, 4, 5])];
    gmailGetAttachmentStreamMock.mockResolvedValueOnce(
      new ReadableStream<Uint8Array>({
        start(controller) {
          for (const chunk of chunks) controller.enqueue(chunk);
          controller.close();
        },
      }),
    );
    const provider = await createProvider("google");

    const stream = await provider.getAttachmentStream(
      "message-1",
      "attachment-1",
    );
    const received: Uint8Array[] = [];
    const reader = stream.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      received.push(value);
    }

    expect(Buffer.concat(received)).toEqual(Buffer.concat(chunks));
    expect(recordProviderRateLimitFromError).not.toHaveBeenCalled();
  });
});

function createMockLogger() {
  return {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    trace: vi.fn(),
    with: vi.fn(),
    flush: vi.fn(),
  } as any;
}

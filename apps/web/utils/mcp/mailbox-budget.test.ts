import { beforeEach, describe, expect, it, vi } from "vitest";
import { createEmailProvider } from "@/utils/email/provider";
import { redis } from "@/utils/redis";
import {
  getEmailProviderRateLimitStateFromRedis,
  isEmailProviderRateLimitRedisConfigured,
} from "@/utils/redis/email-provider-rate-limit";
import { createTestLogger } from "@/__tests__/helpers";
import { createMcpEmailProvider, MailboxBusyError } from "./mailbox-budget";

vi.mock("@/utils/email/provider", () => ({ createEmailProvider: vi.fn() }));
vi.mock("@/utils/redis", () => ({ redis: { eval: vi.fn() } }));
vi.mock("@/utils/redis/email-provider-rate-limit", () => ({
  isEmailProviderRateLimitRedisConfigured: vi.fn(() => true),
  getEmailProviderRateLimitStateFromRedis: vi.fn().mockResolvedValue(null),
  setEmailProviderRateLimitStateInRedis: vi.fn(),
}));

const logger = createTestLogger();

function stubProvider(name: "google" | "microsoft") {
  return {
    name,
    getAccessToken: () => "access-token",
    searchMessages: vi.fn().mockResolvedValue({ messages: [] }),
    getThreadMessages: vi.fn().mockResolvedValue([]),
    getThreadsWithQuery: vi.fn().mockResolvedValue({ threads: [] }),
    getLabels: vi.fn().mockResolvedValue([]),
  };
}

async function createProvider(
  provider: "google" | "microsoft" = "google",
  emailAccountId = "account-1",
) {
  const stub = stubProvider(provider);
  vi.mocked(createEmailProvider).mockResolvedValueOnce(stub as never);
  const budgeted = await createMcpEmailProvider({
    emailAccountId,
    provider,
    logger,
  });
  return { budgeted, stub };
}

// Models the admission Lua with the test clock so fake timers can refill it.
// The real script runs against disposable Redis in __tests__/redis.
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
  vi.mocked(createEmailProvider).mockReset();
  vi.mocked(isEmailProviderRateLimitRedisConfigured).mockReturnValue(true);
  vi.mocked(redis.eval).mockResolvedValue(0);
  vi.mocked(getEmailProviderRateLimitStateFromRedis).mockResolvedValue(null);
});

describe("mailbox budget charges", () => {
  it("charges a Gmail search of 20 in metadata 405 once, before the first request", async () => {
    const { budgeted, stub } = await createProvider();
    stub.searchMessages.mockImplementation(async () => {
      expect(redis.eval).toHaveBeenCalledTimes(1);
      return { messages: [] };
    });

    await budgeted.searchMessages({
      query: "question",
      maxResults: 20,
      format: "metadata",
    });

    expect(redis.eval).toHaveBeenCalledTimes(1);
    expect(redis.eval).toHaveBeenCalledWith(
      expect.any(String),
      ["mcp-mailbox-budget:google:account-1"],
      ["405", "4000", "4000"],
    );
  });

  it("charges read_thread 120 for the full thread", async () => {
    const { budgeted } = await createProvider();

    await budgeted.getThreadMessages("thread-1");

    expect(redis.eval).toHaveBeenCalledWith(
      expect.any(String),
      ["mcp-mailbox-budget:google:account-1"],
      ["120", "4000", "4000"],
    );
  });

  it("charges list_threads of 20 in metadata 5 + 20 x 40 = 805", async () => {
    const { budgeted } = await createProvider();

    await budgeted.getThreadsWithQuery({
      maxResults: 20,
      messageFormat: "metadata",
    });

    expect(redis.eval).toHaveBeenCalledWith(
      expect.any(String),
      ["mcp-mailbox-budget:google:account-1"],
      ["805", "4000", "4000"],
    );
  });

  it.each([
    "google",
    "microsoft",
  ] as const)("lets ten searches of 10 in one minute all go through for %s", async (provider) => {
    mockBucketEval();
    const { budgeted, stub } = await createProvider(provider);

    for (let i = 0; i < 10; i++) {
      await budgeted.searchMessages({
        query: "question",
        maxResults: 10,
        format: "metadata",
      });
    }

    expect(stub.searchMessages).toHaveBeenCalledTimes(10);
    expect(redis.eval).toHaveBeenCalledTimes(10);
  });

  it("admits a call costing more than the whole bucket when it is full", async () => {
    mockBucketEval();
    const { budgeted, stub } = await createProvider();

    // 5 + 50 x 120 = 6005 units, more than the 4000-unit bucket.
    await expect(
      budgeted.getThreadsWithQuery({ maxResults: 50 }),
    ).resolves.toEqual({ threads: [] });

    expect(stub.getThreadsWithQuery).toHaveBeenCalledTimes(1);
    expect(redis.eval).toHaveBeenCalledWith(
      expect.any(String),
      ["mcp-mailbox-budget:google:account-1"],
      ["6005", "4000", "4000"],
    );
  });

  it("answers with retry seconds when the bucket cannot admit the call", async () => {
    vi.mocked(redis.eval).mockResolvedValue(30_000);
    const { budgeted, stub } = await createProvider();

    const error = await budgeted
      .searchMessages({ query: "question", maxResults: 20 })
      .catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(MailboxBusyError);
    expect((error as MailboxBusyError).retryAfterSeconds).toBe(30);
    expect(stub.searchMessages).not.toHaveBeenCalled();
  });

  it("charges methods without a row the default cost", async () => {
    const { budgeted } = await createProvider();

    await budgeted.getLabels();

    expect(redis.eval).toHaveBeenCalledWith(
      expect.any(String),
      ["mcp-mailbox-budget:google:account-1"],
      ["20", "4000", "4000"],
    );
  });
});

describe("mailbox budget sharing and failure", () => {
  it("is shared by two AI apps of one person", async () => {
    mockBucketEval();
    const first = await createProvider("google", "account-1");
    const second = await createProvider("google", "account-1");

    for (let i = 0; i < 3; i++) {
      await first.budgeted.searchMessages({ query: "q", maxResults: 20 });
    }
    await expect(
      first.budgeted.searchMessages({ query: "q", maxResults: 20 }),
    ).rejects.toBeInstanceOf(MailboxBusyError);
    await expect(
      second.budgeted.searchMessages({ query: "q", maxResults: 20 }),
    ).rejects.toBeInstanceOf(MailboxBusyError);

    expect(redis.eval).toHaveBeenCalledWith(
      expect.any(String),
      ["mcp-mailbox-budget:google:account-1"],
      expect.any(Array),
    );
  });

  it("leaves another mailbox untouched when one runs out", async () => {
    mockBucketEval();
    const drained = await createProvider("google", "account-1");
    const other = await createProvider("google", "account-2");

    for (let i = 0; i < 3; i++) {
      await drained.budgeted.searchMessages({ query: "q", maxResults: 20 });
    }
    await expect(
      drained.budgeted.searchMessages({ query: "q", maxResults: 20 }),
    ).rejects.toBeInstanceOf(MailboxBusyError);

    await expect(
      other.budgeted.searchMessages({ query: "q", maxResults: 20 }),
    ).resolves.toEqual({ messages: [] });
  });

  it("lets the call through when Redis is down", async () => {
    vi.mocked(redis.eval).mockRejectedValue(new Error("unavailable"));
    const { budgeted, stub } = await createProvider();

    await expect(
      budgeted.searchMessages({ query: "q", maxResults: 20 }),
    ).resolves.toEqual({ messages: [] });

    expect(stub.searchMessages).toHaveBeenCalledTimes(1);
  });

  it("lets the call through when Redis is not configured", async () => {
    vi.mocked(isEmailProviderRateLimitRedisConfigured).mockReturnValue(false);
    const { budgeted, stub } = await createProvider();

    await expect(
      budgeted.searchMessages({ query: "q", maxResults: 20 }),
    ).resolves.toEqual({ messages: [] });

    expect(redis.eval).not.toHaveBeenCalled();
    expect(stub.searchMessages).toHaveBeenCalledTimes(1);
  });

  it("keeps sync provider methods sync and uncharged", async () => {
    const { budgeted } = await createProvider();

    expect(budgeted.getAccessToken()).toBe("access-token");
    expect(redis.eval).not.toHaveBeenCalled();
  });
});

describe("mailbox busy waits and answers", () => {
  it("waits out 3 seconds left in a provider pause and works", async () => {
    vi.useFakeTimers();
    try {
      const { budgeted, stub } = await createProvider();
      vi.mocked(getEmailProviderRateLimitStateFromRedis)
        .mockResolvedValueOnce({
          provider: "google",
          retryAt: new Date(Date.now() + 3000),
          source: "test",
        })
        .mockResolvedValue(null);

      const call = budgeted.searchMessages({ query: "q", maxResults: 20 });
      await vi.advanceTimersByTimeAsync(3000);

      await expect(call).resolves.toEqual({ messages: [] });
      expect(stub.searchMessages).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("answers with 30 when 30 seconds are left in a provider pause", async () => {
    const { budgeted, stub } = await createProvider();
    vi.mocked(getEmailProviderRateLimitStateFromRedis).mockResolvedValue({
      provider: "google",
      retryAt: new Date(Date.now() + 30_000),
      source: "test",
    });

    const error = await budgeted
      .searchMessages({ query: "q", maxResults: 20 })
      .catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(MailboxBusyError);
    expect((error as MailboxBusyError).retryAfterSeconds).toBe(30);
    expect(stub.searchMessages).not.toHaveBeenCalled();
  });

  it("answers a long pause before creating the provider", async () => {
    vi.mocked(getEmailProviderRateLimitStateFromRedis).mockResolvedValue({
      provider: "google",
      retryAt: new Date(Date.now() + 30_000),
      source: "test",
    });

    const error = await createMcpEmailProvider({
      emailAccountId: "account-1",
      provider: "google",
      logger,
    }).catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(MailboxBusyError);
    expect((error as MailboxBusyError).retryAfterSeconds).toBe(30);
    expect(createEmailProvider).not.toHaveBeenCalled();
  });

  it("waits out a short budget wait and works", async () => {
    vi.useFakeTimers();
    try {
      vi.mocked(redis.eval).mockResolvedValueOnce(3000).mockResolvedValue(0);
      const { budgeted, stub } = await createProvider();

      const call = budgeted.searchMessages({ query: "q", maxResults: 20 });
      await vi.advanceTimersByTimeAsync(3000);

      await expect(call).resolves.toEqual({ messages: [] });
      expect(stub.searchMessages).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("drains and refills the bucket for one mailbox, not the next", async () => {
    vi.useFakeTimers();
    try {
      mockBucketEval();
      const drained = await createProvider("google", "account-1");
      const other = await createProvider("google", "account-2");
      const search = {
        query: "q",
        maxResults: 20,
        format: "metadata",
      } as const;

      for (let i = 0; i < 9; i++) {
        await drained.budgeted.searchMessages(search);
      }
      // 355 tokens left: the 405-unit search waits 750 ms, then goes through.
      const tenth = drained.budgeted.searchMessages(search);
      await vi.advanceTimersByTimeAsync(750);
      await expect(tenth).resolves.toEqual({ messages: [] });

      // Empty bucket: the next search would wait over 5 s, so it answers.
      await expect(
        drained.budgeted.searchMessages(search),
      ).rejects.toBeInstanceOf(MailboxBusyError);
      await expect(other.budgeted.searchMessages(search)).resolves.toEqual({
        messages: [],
      });

      await vi.advanceTimersByTimeAsync(60_000);
      await expect(drained.budgeted.searchMessages(search)).resolves.toEqual({
        messages: [],
      });
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("mailbox budget busy wait option", () => {
  it("answers a 3-second budget wait busy at once when maxBusyWaitMs is 0", async () => {
    vi.mocked(redis.eval).mockResolvedValueOnce(3000).mockResolvedValue(0);
    const stub = stubProvider("google");
    vi.mocked(createEmailProvider).mockResolvedValueOnce(stub as never);
    const budgeted = await createMcpEmailProvider(
      { emailAccountId: "account-1", provider: "google", logger },
      { maxBusyWaitMs: 0 },
    );

    const error = await budgeted
      .searchMessages({ query: "q", maxResults: 20 })
      .catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(MailboxBusyError);
    expect((error as MailboxBusyError).retryAfterSeconds).toBe(3);
    expect(stub.searchMessages).not.toHaveBeenCalled();
  });

  it("answers a short provider pause at once when maxBusyWaitMs is 0", async () => {
    vi.mocked(getEmailProviderRateLimitStateFromRedis).mockResolvedValue({
      provider: "google",
      retryAt: new Date(Date.now() + 3000),
      source: "test",
    });

    const error = await createMcpEmailProvider(
      { emailAccountId: "account-1", provider: "google", logger },
      { maxBusyWaitMs: 0 },
    ).catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(MailboxBusyError);
    expect((error as MailboxBusyError).retryAfterSeconds).toBe(3);
    expect(createEmailProvider).not.toHaveBeenCalled();
  });
});

describe("mailbox budget provider throttling", () => {
  it("answers a Gmail 429 with the provider's retry time", async () => {
    const { budgeted, stub } = await createProvider();
    stub.searchMessages.mockRejectedValueOnce(
      Object.assign(new Error("Rate limit exceeded"), {
        status: 429,
        response: { headers: { "retry-after": "45" } },
      }),
    );

    const error = await budgeted
      .searchMessages({ query: "q", maxResults: 20 })
      .catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(MailboxBusyError);
    expect((error as MailboxBusyError).retryAfterSeconds).toBe(45);
  });

  it("answers an Outlook 429 with the provider's retry time", async () => {
    const { budgeted, stub } = await createProvider("microsoft");
    stub.searchMessages.mockRejectedValueOnce(
      Object.assign(new Error("Too many requests"), {
        statusCode: 429,
        headers: new Headers({ "Retry-After": "90" }),
      }),
    );

    const error = await budgeted
      .searchMessages({ query: "q", maxResults: 20 })
      .catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(MailboxBusyError);
    expect((error as MailboxBusyError).retryAfterSeconds).toBe(90);
  });

  it("passes other provider errors on unchanged", async () => {
    const failure = new Error("invalid_grant");
    const { budgeted, stub } = await createProvider();
    stub.searchMessages.mockRejectedValueOnce(failure);

    await expect(
      budgeted.searchMessages({ query: "q", maxResults: 20 }),
    ).rejects.toBe(failure);
  });
});

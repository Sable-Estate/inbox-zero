import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createScopedLogger } from "@/utils/logger";
import type { EmailAccountWithAI } from "@/utils/llms/types";
import { POST } from "./route";

const NINETY_DAYS_SECONDS = 60 * 60 * 24 * 90;

const {
  store,
  mockRedisGet,
  mockRedisSet,
  mockRedisExpire,
  mockChatCompletionStream,
  mockGetEmailAccountWithAi,
  mockAssertHasAiAccess,
  authState,
} = vi.hoisted(() => {
  const store = new Map<string, string>();
  const mockRedisGet = vi.fn(async (key: string) => store.get(key) ?? null);
  const mockRedisSet = vi.fn(
    async (key: string, value: string, _options?: { ex?: number }) => {
      store.set(key, value);
      return "OK";
    },
  );
  const mockRedisExpire = vi.fn(async () => 1);
  const mockChatCompletionStream = vi.fn();
  const mockGetEmailAccountWithAi = vi.fn();
  const mockAssertHasAiAccess = vi.fn();
  const authState = {
    emailAccountId: "acct-1",
    userId: "user-1",
    email: "acct1@example.test",
  };
  return {
    store,
    mockRedisGet,
    mockRedisSet,
    mockRedisExpire,
    mockChatCompletionStream,
    mockGetEmailAccountWithAi,
    mockAssertHasAiAccess,
    authState,
  };
});

vi.mock("@/utils/redis", () => ({
  redis: {
    get: mockRedisGet,
    set: mockRedisSet,
    expire: mockRedisExpire,
  },
  expire: mockRedisExpire,
}));

vi.mock("@/utils/llms", () => ({
  chatCompletionStream: mockChatCompletionStream,
}));

vi.mock("@/utils/user/get", () => ({
  getEmailAccountWithAi: mockGetEmailAccountWithAi,
}));

vi.mock("@/utils/premium/limits", () => ({
  assertHasAiAccess: mockAssertHasAiAccess,
}));

vi.mock("@/utils/middleware", () => ({
  withEmailAccount: (
    scopeOrHandler:
      | string
      | ((request: NextRequest & Record<string, unknown>) => Promise<Response>),
    maybeHandler?: (
      request: NextRequest & Record<string, unknown>,
    ) => Promise<Response>,
  ) => {
    const handler =
      typeof scopeOrHandler === "function" ? scopeOrHandler : maybeHandler!;
    return (request: NextRequest) =>
      handler(
        Object.assign(request, {
          auth: { ...authState },
          logger: createScopedLogger("test/summarise").with({
            emailAccountId: authState.emailAccountId,
          }),
        }),
      );
  },
}));

describe("POST /api/ai/summarise", () => {
  beforeEach(() => {
    store.clear();
    vi.clearAllMocks();
    authState.emailAccountId = "acct-1";
    authState.userId = "user-1";
    authState.email = "acct1@example.test";

    mockAssertHasAiAccess.mockResolvedValue(undefined);
    mockGetEmailAccountWithAi.mockImplementation(
      async ({ emailAccountId }: { emailAccountId: string }) =>
        createEmailAccount(emailAccountId),
    );
    mockAiSummary("Short summary of email");
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("saves a summary on miss and returns the cached summary on repeat request without calling AI again", async () => {
    const emailText = "Project launch moved to Thursday afternoon at 2pm";

    const firstResponse = await postSummary({ textPlain: emailText });
    expect(firstResponse.status).toBe(200);
    expect(await firstResponse.text()).toBe("Short summary of email");
    expect(mockChatCompletionStream).toHaveBeenCalledTimes(1);

    expect(mockRedisSet).toHaveBeenCalledTimes(1);
    const [savedKey, savedValue, savedOptions] = mockRedisSet.mock.calls[0]!;
    expect(savedKey).toContain("acct-1");
    expect(savedKey).not.toContain(emailText);
    expect(savedKey).not.toContain("Project launch");
    expect(savedValue).toBe("Short summary of email");
    expect(savedOptions).toEqual({ ex: NINETY_DAYS_SECONDS });
    expect(mockRedisExpire).not.toHaveBeenCalled();

    const secondResponse = await postSummary({ textPlain: emailText });
    expect(secondResponse.status).toBe(200);
    expect(await secondResponse.text()).toBe("Short summary of email");
    expect(mockChatCompletionStream).toHaveBeenCalledTimes(1);
  });

  it("keeps summaries isolated between accounts with identical email text", async () => {
    const emailText = "Same newsletter content sent to two accounts";

    mockAiSummary("Summary for account one");
    const acct1Response = await postSummary({ textPlain: emailText });
    expect(await acct1Response.text()).toBe("Summary for account one");

    authState.emailAccountId = "acct-2";
    authState.userId = "user-2";
    authState.email = "acct2@example.test";
    mockAiSummary("Summary for account two");

    const acct2Response = await postSummary({ textPlain: emailText });
    expect(await acct2Response.text()).toBe("Summary for account two");
    expect(mockChatCompletionStream).toHaveBeenCalledTimes(2);

    expect(store.size).toBe(2);
    const [key1, key2] = Array.from(store.keys());
    expect(key1).not.toBe(key2);
    expect(key1).not.toContain(emailText);
    expect(key2).not.toContain(emailText);

    authState.emailAccountId = "acct-1";
    authState.userId = "user-1";
    authState.email = "acct1@example.test";
    const acct1Cached = await postSummary({ textPlain: emailText });
    expect(await acct1Cached.text()).toBe("Summary for account one");
    expect(mockChatCompletionStream).toHaveBeenCalledTimes(2);
  });

  it("still returns the summary and logs without email text when Redis read fails", async () => {
    const emailText = "Sensitive payroll breakdown for Q3";
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    mockRedisGet.mockRejectedValueOnce(new Error("redis read failed"));

    const response = await postSummary({ textPlain: emailText });

    expect(response.status).toBe(200);
    expect(await response.text()).toBe("Short summary of email");
    expect(mockChatCompletionStream).toHaveBeenCalledTimes(1);
    expect(warnSpy).toHaveBeenCalledTimes(1);
    const logged = warnSpy.mock.calls.flat().join(" ");
    expect(logged).toContain("redis read failed");
    expect(logged).not.toContain(emailText);
    expect(logged).not.toContain("Sensitive payroll");
  });

  it("still returns the summary and logs without email text when Redis save fails", async () => {
    const emailText = "Sensitive payroll breakdown for Q3";
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    mockRedisSet.mockRejectedValueOnce(new Error("redis save failed"));

    const response = await postSummary({ textPlain: emailText });

    expect(response.status).toBe(200);
    expect(await response.text()).toBe("Short summary of email");
    expect(warnSpy).toHaveBeenCalledTimes(1);
    const logged = warnSpy.mock.calls.flat().join(" ");
    expect(logged).toContain("redis save failed");
    expect(logged).not.toContain(emailText);
    expect(logged).not.toContain("Sensitive payroll");
  });

  it("does not save empty or whitespace-only summary text from the AI", async () => {
    mockAiSummary("");
    const emptyResponse = await postSummary({
      textPlain: "Email with empty AI response",
    });
    expect(emptyResponse.status).toBe(200);
    expect(mockRedisSet).not.toHaveBeenCalled();

    mockAiSummary("   \n  ");
    const whitespaceResponse = await postSummary({
      textPlain: "Email with whitespace AI response",
    });
    expect(whitespaceResponse.status).toBe(200);
    expect(mockRedisSet).not.toHaveBeenCalled();
  });

  it("preserves the AI prompt format and checks AI access before reading the cache", async () => {
    const emailText = "Dinner reservation confirmed for 7pm";
    await postSummary({ textPlain: emailText });

    expect(mockChatCompletionStream).toHaveBeenCalledWith(
      expect.objectContaining({
        messages: [
          {
            role: "system",
            content: `You are an email assistant. You summarise emails.
  Summarise each email in a short ~5 word sentence.
  If you need to summarise a longer email, you can use bullet points. Each bullet should be ~5 words.`,
          },
          {
            role: "user",
            content: `Summarise this:\n${emailText}`,
          },
        ],
      }),
    );

    vi.clearAllMocks();
    mockAssertHasAiAccess.mockRejectedValueOnce(new Error("AI access denied"));

    await expect(postSummary({ textPlain: emailText })).rejects.toThrow(
      "AI access denied",
    );
    expect(mockRedisGet).not.toHaveBeenCalled();
    expect(mockChatCompletionStream).not.toHaveBeenCalled();
  });
});

function postSummary(body: { textPlain?: string; textHtml?: string }) {
  return POST(createRequest(body), { params: Promise.resolve({}) });
}

function createRequest(body: { textPlain?: string; textHtml?: string }) {
  return new NextRequest("http://localhost:3000/api/ai/summarise", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

function createEmailAccount(
  emailAccountId: string,
): EmailAccountWithAI & { name: string | null } {
  return {
    id: emailAccountId,
    userId: `user-${emailAccountId}`,
    email: `${emailAccountId}@example.test`,
    name: null,
    about: null,
    multiRuleSelectionEnabled: false,
    sensitiveDataPolicy: "ALLOW",
    timezone: null,
    calendarBookingLink: null,
    user: {
      aiModel: null,
      aiProvider: null,
      aiApiKey: null,
    },
    account: {
      provider: "google",
    },
  };
}

function mockAiSummary(summaryText: string) {
  mockChatCompletionStream.mockImplementation(
    async ({
      onEnd,
    }: {
      onEnd?: (result: { text: string }) => Promise<void>;
    }) => {
      await onEnd?.({ text: summaryText });
      return {
        toTextStreamResponse: () => new Response(summaryText),
      };
    },
  );
}

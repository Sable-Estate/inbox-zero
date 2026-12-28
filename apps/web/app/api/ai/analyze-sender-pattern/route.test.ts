import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { afterMock, headersMock, isValidInternalApiKeyMock } = vi.hoisted(
  () => ({
    afterMock: vi.fn(),
    headersMock: vi.fn(),
    isValidInternalApiKeyMock: vi.fn(),
  }),
);

vi.mock("next/headers", () => ({
  headers: headersMock,
}));

vi.mock("next/server", async (importOriginal) => {
  const original = await importOriginal<typeof import("next/server")>();
  return {
    ...original,
    after: afterMock,
  };
});

vi.mock("@/utils/middleware", async () => {
  const { createWithErrorTestMiddleware } = await vi.importActual<
    typeof import("@/__tests__/helpers")
  >("@/__tests__/helpers");

  return createWithErrorTestMiddleware();
});

vi.mock("@/utils/internal-api", () => ({
  isValidInternalApiKey: isValidInternalApiKeyMock,
}));

vi.mock("@/utils/prisma", () => ({
  default: {
    emailAccount: {
      findUnique: vi.fn(),
    },
    newsletter: {
      findFirst: vi.fn(),
      findUnique: vi.fn(),
      upsert: vi.fn(),
    },
  },
}));

vi.mock("@/utils/ai/choose-rule/ai-detect-recurring-pattern", () => ({
  aiDetectRecurringPattern: vi.fn(),
}));

vi.mock("@/utils/email", () => ({
  canonicalizeEmailAddress: vi.fn((value: string) => value.toLowerCase()),
  extractEmailAddress: vi.fn((value: string) => value),
}));

vi.mock("@/utils/get-email-from-message", () => ({
  getEmailForLLM: vi.fn(),
}));

vi.mock("@/utils/rule/learned-patterns", () => ({
  saveLearnedPattern: vi.fn(),
}));

vi.mock("@/utils/rule/ai-sender-pattern-learning", () => ({
  shouldLearnAiSenderPatterns: vi.fn(() => true),
}));

vi.mock("@/utils/rule/check-sender-rule-history", () => ({
  checkSenderRuleHistory: vi.fn(),
}));

vi.mock("@/utils/email/provider", () => ({
  createEmailProvider: vi.fn(),
}));

vi.mock("@/utils/senders/record", () => ({
  upsertSenderRecord: vi.fn(),
}));

import { POST } from "./route";
import prisma from "@/utils/prisma";
import { aiDetectRecurringPattern } from "@/utils/ai/choose-rule/ai-detect-recurring-pattern";
import { shouldLearnAiSenderPatterns } from "@/utils/rule/ai-sender-pattern-learning";
import { createEmailProvider } from "@/utils/email/provider";
import { saveLearnedPattern } from "@/utils/rule/learned-patterns";
import { checkSenderRuleHistory } from "@/utils/rule/check-sender-rule-history";
import { upsertSenderRecord } from "@/utils/senders/record";

describe("analyze sender pattern route", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    headersMock.mockResolvedValue(new Headers());
    isValidInternalApiKeyMock.mockReturnValue(true);
    vi.mocked(shouldLearnAiSenderPatterns).mockReturnValue(true);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("returns 401 when the internal API key is invalid", async () => {
    isValidInternalApiKeyMock.mockReturnValue(false);
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    const response = await POST(createRequest() as never, {} as never);

    expect(response.status).toBe(401);
    await expect(response.json()).resolves.toEqual({
      error: "Invalid API key",
    });
    expect(afterMock).not.toHaveBeenCalled();
    expect(errorSpy).not.toHaveBeenCalled();
  });

  it("skips analysis when any sender casing variant was already analyzed", async () => {
    vi.mocked(prisma.emailAccount.findUnique).mockResolvedValue({
      id: "email-account-1",
      aiLabelsEnabled: true,
    } as any);
    vi.mocked(prisma.newsletter.findFirst).mockResolvedValue({
      id: "newsletter-1",
      patternAnalyzed: true,
    } as any);

    const response = await POST(createRequest() as never, {} as never);

    expect(response.status).toBe(200);
    const processInBackground = afterMock.mock.calls[0]?.[0];
    if (!processInBackground) throw new Error("Background process not queued");
    await processInBackground();
    expect(prisma.newsletter.findFirst).toHaveBeenCalledWith({
      where: {
        emailAccountId: "email-account-1",
        email: {
          equals: "sender@example.com",
          mode: "insensitive",
        },
        patternAnalyzed: true,
      },
    });
    expect(aiDetectRecurringPattern).not.toHaveBeenCalled();
  });

  it("skips analysis when AI sender pattern learning is disabled", async () => {
    vi.mocked(shouldLearnAiSenderPatterns).mockReturnValue(false);
    vi.mocked(prisma.emailAccount.findUnique).mockResolvedValue({
      id: "email-account-1",
      user: { aiProvider: null, aiModel: null },
    } as any);

    const response = await POST(createRequest() as never, {} as never);

    expect(response.status).toBe(200);
    const processInBackground = afterMock.mock.calls[0]?.[0];
    if (!processInBackground) throw new Error("Background process not queued");
    await processInBackground();
    expect(shouldLearnAiSenderPatterns).toHaveBeenCalled();
    expect(prisma.newsletter.findFirst).not.toHaveBeenCalled();
    expect(aiDetectRecurringPattern).not.toHaveBeenCalled();
  });

  it("with AI labels off saves no pattern and does not mark the sender", async () => {
    vi.mocked(prisma.emailAccount.findUnique).mockResolvedValue({
      id: "email-account-1",
      aiLabelsEnabled: false,
      user: { aiProvider: null, aiModel: null },
    } as any);

    const response = await POST(createRequest() as never, {} as never);

    expect(response.status).toBe(200);
    const processInBackground = afterMock.mock.calls[0]?.[0];
    if (!processInBackground) throw new Error("Background process not queued");
    await processInBackground();
    expect(createEmailProvider).not.toHaveBeenCalled();
    expect(aiDetectRecurringPattern).not.toHaveBeenCalled();
    expect(saveLearnedPattern).not.toHaveBeenCalled();
    expect(prisma.newsletter.upsert).not.toHaveBeenCalled();
  });

  describe.each([3, 5])("a one-way sender with %i mails", (mailCount) => {
    function setUp(aiLabelsEnabled: boolean) {
      vi.mocked(prisma.emailAccount.findUnique).mockResolvedValue({
        id: "email-account-1",
        aiLabelsEnabled,
        user: { aiProvider: null, aiModel: null },
        account: { provider: "google" },
        rules: [{ id: "rule-news", name: "News", instructions: "Newsletters" }],
      } as any);
      vi.mocked(prisma.newsletter.findFirst).mockResolvedValue(null);
      const threads = Array.from({ length: mailCount }, (_, index) => ({
        id: `thread-${index}`,
      }));
      vi.mocked(createEmailProvider).mockResolvedValue({
        getThreadsWithQuery: vi.fn().mockResolvedValue({ threads }),
        getThreadMessages: vi.fn(async (threadId: string) => [
          { id: `${threadId}-m`, headers: { from: "sender@example.com" } },
        ]),
      } as any);
      vi.mocked(checkSenderRuleHistory).mockResolvedValue({
        hasConsistentRule: true,
        consistentRuleName: "News",
        totalEmails: mailCount,
        ruleMatches: new Map([["News", mailCount]]),
      } as any);
      vi.mocked(aiDetectRecurringPattern).mockResolvedValue({
        matchedRule: "News",
        explanation: "made up",
      } as any);
    }

    async function runInBackground() {
      const response = await POST(createRequest() as never, {} as never);
      expect(response.status).toBe(200);
      const processInBackground = afterMock.mock.calls[0]?.[0];
      if (!processInBackground)
        throw new Error("Background process not queued");
      await processInBackground();
    }

    it("with AI labels off saves no pattern and does not mark the sender", async () => {
      setUp(false);

      await runInBackground();

      expect(createEmailProvider).not.toHaveBeenCalled();
      expect(aiDetectRecurringPattern).not.toHaveBeenCalled();
      expect(saveLearnedPattern).not.toHaveBeenCalled();
      expect(upsertSenderRecord).not.toHaveBeenCalled();
    });

    it("with AI labels on saves the pattern and marks the sender", async () => {
      setUp(true);

      await runInBackground();

      expect(aiDetectRecurringPattern).toHaveBeenCalled();
      expect(saveLearnedPattern).toHaveBeenCalledWith(
        expect.objectContaining({ ruleId: "rule-news" }),
      );
      expect(upsertSenderRecord).toHaveBeenCalledWith(
        expect.objectContaining({
          changes: expect.objectContaining({ patternAnalyzed: true }),
        }),
      );
    });
  });
});

function createRequest() {
  return new Request("https://example.com/api/ai/analyze-sender-pattern", {
    method: "POST",
    headers: {
      "content-type": "application/json",
    },
    body: JSON.stringify({
      emailAccountId: "email-account-1",
      from: "sender@example.com",
    }),
  });
}

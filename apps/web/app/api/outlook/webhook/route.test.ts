import { NextRequest, NextResponse } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { redis } from "@/utils/redis";
import { processHistoryForUser } from "@/utils/webhook/outlook/process-history";
import {
  cleanupWebhookAccountOnRateLimitSkip,
  findMailboxIdsBySubscriptionId,
  getWebhookEmailAccount,
} from "@/utils/webhook/validate-webhook-account";
import { getEmailProviderRateLimitState } from "@/utils/email/rate-limit";
import { catchUpAfterOutlookRateLimit } from "@/utils/outlook/rate-limit-catch-up";
import { markOutlookRateLimitCatchUp } from "@/utils/redis/outlook-rate-limit-catch-up";
import { noteMailWorkFailure, saveMailWork } from "@/utils/mail-work/store";
import { POST as webhook } from "./route";

vi.mock("server-only", () => ({}));
vi.mock("@/env", () => ({
  env: { MICROSOFT_WEBHOOK_CLIENT_STATE: "valid-state" },
}));
vi.mock("@/utils/middleware", async () => {
  const { createWithErrorTestMiddleware } = await import("@/__tests__/helpers");
  return createWithErrorTestMiddleware();
});
vi.mock("@/utils/redis", () => ({
  redis: { exists: vi.fn(), set: vi.fn(), publish: vi.fn() },
}));
vi.mock("@/utils/webhook/outlook/process-history", () => ({
  processHistoryForUser: vi.fn(),
}));
vi.mock("@/utils/webhook/validate-webhook-account", () => ({
  cleanupWebhookAccountOnRateLimitSkip: vi.fn(),
  findMailboxIdsBySubscriptionId: vi.fn(),
  getWebhookEmailAccount: vi.fn(),
}));
vi.mock("@/utils/mail-work/store", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/utils/mail-work/store")>()),
  noteMailWorkFailure: vi.fn(),
  saveMailWork: vi.fn(),
}));
vi.mock("@/utils/email/rate-limit", () => ({
  getEmailProviderRateLimitState: vi.fn(),
  getProviderRateLimitRetryAfterSeconds: vi.fn(),
}));
vi.mock("@/utils/outlook/rate-limit-catch-up", () => ({
  catchUpAfterOutlookRateLimit: vi.fn(),
}));
vi.mock("@/utils/redis/outlook-rate-limit-catch-up", () => ({
  markOutlookRateLimitCatchUp: vi.fn(),
}));
vi.mock("@/utils/webhook/error-handler", () => ({
  handleWebhookError: vi.fn(),
}));
vi.mock(
  "@/app/api/outlook/webhook/process-lifecycle",
  async (importActual) => ({
    ...(await importActual<
      typeof import("@/app/api/outlook/webhook/process-lifecycle")
    >()),
    processOutlookLifecycleNotification: vi.fn(),
  }),
);
vi.mock("@/utils/logger-flush", () => ({
  runWithBackgroundLoggerFlush: ({ task }: { task: () => Promise<void> }) =>
    task(),
}));

const POST = (request: NextRequest) =>
  webhook(request, { params: Promise.resolve({}) });

describe("Outlook realtime webhook hints", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    vi.mocked(findMailboxIdsBySubscriptionId).mockResolvedValue(
      new Map([["subscription-a", "account-a"]]),
    );
    vi.mocked(getWebhookEmailAccount).mockResolvedValue({
      id: "account-a",
    } as never);
    vi.mocked(redis.exists).mockResolvedValue(1);
    vi.mocked(redis.set).mockResolvedValue("OK");
    vi.mocked(processHistoryForUser).mockResolvedValue(
      NextResponse.json({ ok: true }),
    );
  });
  it("rejects unverified notifications without hints or automation", async () => {
    expect((await POST(request("invalid"))).status).toBe(403);
    expect(redis.publish).not.toHaveBeenCalled();
    expect(getWebhookEmailAccount).not.toHaveBeenCalled();
    expect(processHistoryForUser).not.toHaveBeenCalled();
  });
  it("uses resolved subscription ownership for hints and preserves processor input", async () => {
    expect((await POST(request())).status).toBe(200);
    await vi.waitFor(() =>
      expect(processHistoryForUser).toHaveBeenCalledOnce(),
    );
    expect(getWebhookEmailAccount).toHaveBeenCalledWith(
      { id: "account-a" },
      expect.anything(),
    );
    expect(redis.publish).toHaveBeenCalledWith("local-mail:account-a", "{}");
    expect(processHistoryForUser).toHaveBeenCalledWith(
      expect.objectContaining({
        subscriptionId: "subscription-a",
        isNewMessage: true,
        resourceData: { id: "message-a" },
        preloadedEmailAccount: { id: "account-a" },
      }),
    );
  });
  it.each([
    "no-interest",
    "redis-failure",
  ])("preserves automation for %s", async (scenario) => {
    if (scenario === "no-interest")
      vi.mocked(redis.exists).mockResolvedValue(0);
    else vi.mocked(redis.exists).mockRejectedValue(new Error("Unavailable"));
    expect((await POST(request())).status).toBe(200);
    await vi.waitFor(() =>
      expect(processHistoryForUser).toHaveBeenCalledOnce(),
    );
    expect(redis.publish).not.toHaveBeenCalled();
  });
  it("does not delay later automation notifications while Redis is stalled", async () => {
    let release!: (value: number) => void;
    const blockedRedis = new Promise<number>((resolve) => {
      release = resolve;
    });
    vi.mocked(redis.exists).mockReturnValue(blockedRedis);
    try {
      expect((await POST(request("valid-state", 2))).status).toBe(200);
      await vi.waitFor(() =>
        expect(processHistoryForUser).toHaveBeenCalledTimes(2),
      );
      expect(redis.publish).not.toHaveBeenCalled();
    } finally {
      release(0);
      await blockedRedis;
    }
  });

  it("skips automation while the account is rate limited", async () => {
    vi.mocked(getEmailProviderRateLimitState).mockResolvedValue({
      provider: "microsoft",
      retryAt: new Date(Date.now() + 60_000),
      source: "outlook/webhook",
    });
    vi.mocked(cleanupWebhookAccountOnRateLimitSkip).mockResolvedValue();

    expect((await POST(request("valid-state", 2))).status).toBe(200);
    await vi.waitFor(() =>
      expect(cleanupWebhookAccountOnRateLimitSkip).toHaveBeenCalledTimes(2),
    );
    expect(processHistoryForUser).not.toHaveBeenCalled();
    expect(markOutlookRateLimitCatchUp).toHaveBeenCalledWith(
      expect.objectContaining({ emailAccountId: "account-a" }),
    );
    expect(catchUpAfterOutlookRateLimit).not.toHaveBeenCalled();
  });

  it("catches up on skipped mail once a notification is processed", async () => {
    expect((await POST(request())).status).toBe(200);
    await vi.waitFor(() =>
      expect(catchUpAfterOutlookRateLimit).toHaveBeenCalledWith(
        expect.objectContaining({ emailAccountId: "account-a" }),
      ),
    );
    expect(processHistoryForUser).toHaveBeenCalledOnce();
  });

  it("does not publish when subscription ownership is unknown", async () => {
    vi.mocked(findMailboxIdsBySubscriptionId).mockResolvedValue(
      new Map([["subscription-a", null]]),
    );
    await POST(request());
    await vi.waitFor(() =>
      expect(processHistoryForUser).toHaveBeenCalledOnce(),
    );
    expect(redis.publish).not.toHaveBeenCalled();
    expect(saveMailWork).toHaveBeenCalledWith([], expect.any(Number));
  });

  it.each([
    "lookup",
    "insert",
  ])("answers 503 when the %s fails, and processes nothing", async (step) => {
    const error = new Error("Database unavailable");
    if (step === "lookup")
      vi.mocked(findMailboxIdsBySubscriptionId).mockRejectedValue(error);
    else vi.mocked(saveMailWork).mockRejectedValue(error);
    expect((await POST(request())).status).toBe(503);
    expect(processHistoryForUser).not.toHaveBeenCalled();
  });

  it("answers 503 when saving takes longer than 2 seconds", async () => {
    vi.useFakeTimers();
    try {
      vi.mocked(saveMailWork).mockReturnValue(new Promise(() => {}));
      const answer = POST(request());
      let answered = false;
      answer.finally(() => {
        answered = true;
      });
      await vi.advanceTimersByTimeAsync(1900);
      expect(answered).toBe(false);
      await vi.advanceTimersByTimeAsync(200);
      expect((await answer).status).toBe(503);
      expect(processHistoryForUser).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("notes a failure outside the message processor for its row", async () => {
    const error = new Error("Could not create the provider");
    vi.mocked(processHistoryForUser).mockRejectedValue(error);
    await POST(request());
    await vi.waitFor(() =>
      expect(noteMailWorkFailure).toHaveBeenCalledWith(
        { emailAccountId: "account-a", messageId: "message-a" },
        expect.objectContaining({ error }),
      ),
    );
  });
});
function request(clientState = "valid-state", count = 1) {
  return new NextRequest("http://localhost/api/outlook/webhook", {
    method: "POST",
    body: JSON.stringify({
      value: Array.from({ length: count }, (_, index) => ({
        subscriptionId: "subscription-a",
        clientState,
        changeType: "created",
        resourceData: { id: index ? `message-${index}` : "message-a" },
      })),
    }),
  });
}

import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { createTestLogger } from "@/__tests__/helpers";
import prisma from "@/utils/prisma";
import { getWebhookEmailAccount } from "@/utils/webhook/validate-webhook-account";
import { createManagedOutlookSubscription } from "@/utils/outlook/subscription-manager";
import { processOutlookLifecycleNotification } from "@/app/api/outlook/webhook/process-lifecycle";

vi.mock("@/utils/prisma", () => ({
  default: {
    emailAccount: {
      updateMany: vi.fn(),
    },
  },
}));
vi.mock("@/utils/webhook/validate-webhook-account", () => ({
  getWebhookEmailAccount: vi.fn(),
}));
vi.mock("@/utils/outlook/subscription-manager", () => ({
  createManagedOutlookSubscription: vi.fn(),
}));

describe("processOutlookLifecycleNotification", () => {
  const logger = createTestLogger();

  beforeAll(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-04-16T11:30:00.000Z"));
  });

  afterAll(() => {
    vi.useRealTimers();
  });

  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("force refreshes the subscription when reauthorization is required", async () => {
    vi.mocked(getWebhookEmailAccount).mockResolvedValue({
      id: "email-account-id",
      email: "user@example.com",
      watchEmailsSubscriptionId: "current-subscription-id",
    } as any);

    await processOutlookLifecycleNotification({
      notification: {
        subscriptionId: "current-subscription-id",
        lifecycleEvent: "reauthorizationRequired",
      } as any,
      logger,
    });

    expect(createManagedOutlookSubscription).toHaveBeenCalledWith({
      emailAccountId: "email-account-id",
      logger: expect.anything(),
      forceRefresh: true,
    });
  });

  it("ends the stored subscription and recreates it after subscriptionRemoved", async () => {
    vi.mocked(getWebhookEmailAccount).mockResolvedValue({
      id: "email-account-id",
      email: "user@example.com",
      watchEmailsSubscriptionId: "stale-subscription-id",
    } as any);
    vi.mocked(createManagedOutlookSubscription).mockResolvedValue({
      subscriptionId: "refreshed-subscription-id",
      expirationDate: new Date("2026-04-17T00:00:00.000Z"),
    } as any);

    await processOutlookLifecycleNotification({
      notification: {
        subscriptionId: "stale-subscription-id",
        lifecycleEvent: "subscriptionRemoved",
      } as any,
      logger,
    });

    expect(createManagedOutlookSubscription).toHaveBeenCalledWith({
      emailAccountId: "email-account-id",
      logger: expect.anything(),
      forceRefresh: true,
    });
    // Before the new one is created: a renewal that fails must look ended.
    expect(prisma.emailAccount.updateMany).toHaveBeenCalledWith({
      where: {
        id: "email-account-id",
        watchEmailsSubscriptionId: "stale-subscription-id",
        watchEmailsExpirationDate: { gt: new Date() },
      },
      data: { watchEmailsExpirationDate: new Date() },
    });
    expect(
      vi.mocked(prisma.emailAccount.updateMany).mock.invocationCallOrder[0],
    ).toBeLessThan(
      vi.mocked(createManagedOutlookSubscription).mock.invocationCallOrder[0],
    );
  });

  it("does not touch the subscription for unknown lifecycle events", async () => {
    vi.mocked(getWebhookEmailAccount).mockResolvedValue({
      id: "email-account-id",
      email: "user@example.com",
      watchEmailsSubscriptionId: "current-subscription-id",
    } as any);

    await processOutlookLifecycleNotification({
      notification: {
        subscriptionId: "current-subscription-id",
        lifecycleEvent: "unknownFutureEvent",
      } as any,
      logger,
    });

    expect(createManagedOutlookSubscription).not.toHaveBeenCalled();
  });
});

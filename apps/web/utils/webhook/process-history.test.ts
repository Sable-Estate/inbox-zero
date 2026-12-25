import { beforeEach, describe, expect, it, vi } from "vitest";
import { createTestLogger } from "@/__tests__/helpers";
import prisma from "@/utils/prisma";
import { processProviderHistory } from "@/utils/webhook/process-history";
import { processHistoryForUser as processGoogleHistoryForUser } from "@/utils/webhook/google/process-history";
import { processHistoryForUser as processOutlookHistoryForUser } from "@/utils/webhook/outlook/process-history";
import { requestMailCheck } from "@/utils/mail-work/request";

vi.mock("@/utils/prisma", () => ({
  default: {
    emailAccount: {
      findUnique: vi.fn(),
    },
  },
}));
vi.mock("@/utils/webhook/google/process-history", () => ({
  processHistoryForUser: vi.fn(),
}));
vi.mock("@/utils/webhook/outlook/process-history", () => ({
  processHistoryForUser: vi.fn(),
}));
vi.mock("@/utils/mail-work/request", async (importActual) => ({
  ...(await importActual<typeof import("@/utils/mail-work/request")>()),
  requestMailCheck: vi.fn(),
}));

describe("processProviderHistory", () => {
  const logger = createTestLogger();

  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("starts a mail check for Outlook when no specific resource data is provided", async () => {
    vi.mocked(prisma.emailAccount.findUnique).mockResolvedValue({
      id: "email-account-id",
    } as any);

    const outcome = await processProviderHistory({
      provider: "microsoft",
      emailAddress: "user@example.com",
      subscriptionId: "subscription-id",
      logger,
    });

    expect(outcome).toBe("mail-check-started");
    expect(requestMailCheck).toHaveBeenCalledWith({
      emailAccountId: "email-account-id",
      from: expect.any(Date),
    });
    expect(processOutlookHistoryForUser).not.toHaveBeenCalled();
  });

  it("uses the direct Outlook history path when resource data is provided", async () => {
    await processProviderHistory({
      provider: "microsoft",
      emailAddress: "user@example.com",
      subscriptionId: "subscription-id",
      resourceData: {
        id: "message-id",
        conversationId: "thread-id",
      },
      logger,
    });

    expect(processOutlookHistoryForUser).toHaveBeenCalledWith({
      subscriptionId: "subscription-id",
      resourceData: {
        id: "message-id",
        conversationId: "thread-id",
      },
      logger,
    });
    expect(requestMailCheck).not.toHaveBeenCalled();
  });

  it("keeps the Google history path unchanged", async () => {
    await processProviderHistory({
      provider: "google",
      emailAddress: "user@example.com",
      historyId: 123,
      startHistoryId: 100,
      logger,
    });

    expect(processGoogleHistoryForUser).toHaveBeenCalledWith(
      {
        emailAddress: "user@example.com",
        historyId: 123,
      },
      {
        startHistoryId: "100",
      },
      logger,
    );
  });
});

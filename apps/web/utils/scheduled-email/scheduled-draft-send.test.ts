import { beforeEach, describe, expect, it, vi } from "vitest";
import prisma from "@/utils/__mocks__/prisma";
import { createScopedLogger } from "@/utils/logger";
import { createEmailProvider } from "@/utils/email/provider";
import { createMockEmailProvider } from "@/utils/__mocks__/email-provider";
import { sendDraftForMcp } from "@/utils/mcp/send-draft";
import { processScheduledEmail } from "@/utils/scheduled-email/service";
import type { EmailProvider } from "@/utils/email/types";
import type { ScheduledEmail } from "@/generated/prisma/client";

vi.mock("server-only", () => ({}));
vi.mock("@/utils/prisma");
vi.mock("@/utils/redis", () => {
  const store = new Map<string, unknown>();
  return {
    redis: {
      set: async (key: string, value: unknown) => {
        store.set(key, value);
        return "OK";
      },
      getdel: async (key: string) => {
        const value = store.get(key) ?? null;
        store.delete(key);
        return value;
      },
    },
  };
});
vi.mock("@/utils/upstash", () => ({ publishToQstashAt: vi.fn() }));
vi.mock("@/utils/mail", () => ({ ensureEmailSendingEnabled: vi.fn() }));
vi.mock("@/utils/email/provider", () => ({ createEmailProvider: vi.fn() }));
vi.mock("@/utils/mcp/account-selection", () => ({
  resolveMcpEmailAccount: vi.fn(async () => ({
    id: "acc-1",
    provider: "google",
    email: "me@example.com",
  })),
}));

const logger = createScopedLogger("scheduled-draft-send-test");

// Runs the real MCP schedule, stored payload parse, durable send and compose
// draft send; only the mailbox and the database are fake.
describe.each([
  "google",
  "microsoft",
] as const)("%s scheduled send of a draft with files", (providerName) => {
  let provider: EmailProvider;

  beforeEach(() => {
    vi.resetAllMocks();
    provider = createMockEmailProvider({
      name: providerName,
      getDraft: vi.fn().mockResolvedValue({
        id: "draft-1",
        threadId: "thread-1",
        subject: "Fwd: Report",
        headers: { to: "a@example.com" },
        textHtml: "<p>See below</p><img src='cid:logo'>",
      }),
      getDraftAttachments: vi.fn().mockResolvedValue({
        attachments: [
          { filename: "report.pdf" },
          { filename: "logo.png", contentId: "logo" },
        ],
      }),
      updateDraft: vi.fn().mockResolvedValue(undefined),
      sendDraft: vi
        .fn()
        .mockResolvedValue({ messageId: "sent-1", threadId: "thread-1" }),
      sendEmailWithHtml: vi.fn(),
    } as Partial<EmailProvider>);
    vi.mocked(createEmailProvider).mockResolvedValue(provider);
  });

  it("sends the mailbox draft at fire time, never a rebuilt message", async () => {
    prisma.scheduledEmail.findUnique.mockResolvedValue(null);
    prisma.scheduledEmail.create.mockImplementation((async ({
      data,
    }: {
      data: Partial<ScheduledEmail>;
    }) => ({ id: "sched-1", ...data })) as never);

    const sendAt = new Date(Date.now() + 60 * 60_000);
    const request = {
      userId: "u1",
      draftId: "draft-1",
      sendAt: sendAt.toISOString(),
      logger,
    };
    const preview = await sendDraftForMcp(request);
    await sendDraftForMcp({
      ...request,
      confirmationId: (preview as { confirmationId: string }).confirmationId,
    });
    expect(provider.sendDraft).not.toHaveBeenCalled();

    const saved = prisma.scheduledEmail.create.mock.calls[0][0]
      .data as ScheduledEmail;
    const due = new Date(sendAt.getTime() + 1000);
    prisma.scheduledEmail.findUnique.mockResolvedValue({
      ...saved,
      id: "sched-1",
      status: "PENDING",
      updatedAt: due,
      processingStartedAt: null,
      executionQueuedAt: null,
      heldForUndo: false,
    } as ScheduledEmail);
    prisma.scheduledEmail.updateMany.mockResolvedValue({ count: 1 });
    prisma.emailAccount.findUniqueOrThrow.mockResolvedValue({
      account: { provider: providerName },
    } as never);
    prisma.emailSendOperation.findUnique.mockResolvedValue(null);
    prisma.emailSendOperation.create.mockImplementation((async ({
      data,
    }: {
      data: object;
    }) => ({ id: "op-1", status: "PROCESSING", ...data })) as never);
    prisma.emailSendOperation.findUniqueOrThrow.mockResolvedValue({
      processingStartedAt: due,
    } as never);

    await processScheduledEmail("sched-1", logger, due);

    expect(provider.sendDraft).toHaveBeenCalledTimes(1);
    expect(provider.sendDraft).toHaveBeenCalledWith("draft-1");
    expect(provider.sendEmailWithHtml).not.toHaveBeenCalled();
    expect(prisma.scheduledEmail.updateMany).toHaveBeenLastCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ status: "SENT" }),
      }),
    );
  });
});

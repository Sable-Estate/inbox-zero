import { beforeEach, describe, expect, it, vi } from "vitest";
import prisma from "@/utils/__mocks__/prisma";
import { createMockEmailProvider } from "@/utils/__mocks__/email-provider";
import { EmailSendOperationStatus } from "@/generated/prisma/enums";
import { createScopedLogger } from "@/utils/logger";
import { SafeError } from "@/utils/error";
import { discardComposeDraft } from "@/utils/email/compose-draft";
import { createEmailProvider } from "@/utils/email/provider";
import { executeDurableEmailSend } from "./durable-email-send";

vi.mock("@/utils/prisma");
vi.mock("@/utils/email/provider", () => ({ createEmailProvider: vi.fn() }));
vi.mock("@/utils/email/compose-draft", () => ({
  discardDraftReplacedBySend: vi.fn(),
  discardComposeDraft: vi.fn(),
  assertConfirmedAttachments: vi.fn(),
}));
vi.mock("@/utils/email/provider-health", () => ({
  classifyEmailAccountProviderIssue: ({ error }: { error: Error }) =>
    error.message === "invalid_grant" ? { reason: "invalid_grant" } : null,
}));
vi.mock("@/utils/email/is-provider-rate-limit-error", () => ({
  isEmailProviderRateLimitError: ({ error }: { error: Error }) =>
    error.message === "rate limited",
}));
vi.mock("@/utils/email/sent-message-open/sent-message-open.server", () => ({
  sendHtmlEmailWithOpenTracking: ({
    email,
    emailProvider,
  }: {
    email: { providerDraftId?: string };
    emailProvider: ReturnType<typeof createMockEmailProvider>;
  }) =>
    email.providerDraftId
      ? emailProvider.sendDraft(email.providerDraftId)
      : emailProvider.sendEmailWithHtml(email as never),
}));

const sendFrom = {
  emailAccountId: "other",
  headerMessageId: "<h@example.com>",
  references: "<r@example.com>",
};
const base = {
  mutationId: "7f0c3b9e-2c1d-4d6e-9b2a-1f0e5d4c3b2a",
  queuedAt: Date.now(),
  threadId: "home-thread",
  messageIds: ["home-message"],
  email: {
    sendFrom,
    from: "alias@example.com",
    to: "person@example.com",
    subject: "Reply",
    messageHtml: "<p>Hello</p>",
    replyToEmail: {
      threadId: "home-thread",
      messageId: "home-message",
      headerMessageId: "<h@example.com>",
    },
  },
};
const withFiles = {
  ...base,
  email: { ...base.email, providerDraftId: "home-draft" },
};
const file = {
  id: "f1",
  filename: "a.txt",
  mimeType: "text/plain",
  size: 3,
  disposition: "attachment" as const,
  messageId: "home-draft",
  providerAttachmentId: "pa1",
};

function providers({
  homeFiles = [file] as (typeof file)[] | null,
  chosen = {},
}: {
  homeFiles?: (typeof file)[] | null;
  chosen?: object;
} = {}) {
  const home = createMockEmailProvider({
    getDraftAttachments: vi.fn(async () =>
      homeFiles ? { messageId: "home-draft", attachments: homeFiles } : null,
    ),
    getAttachment: vi.fn(async () => ({ data: "YWJj", size: 3 })),
  } as never);
  const other = createMockEmailProvider({
    createDraft: vi.fn().mockResolvedValue({ id: "copy" }),
    addDraftAttachment: vi.fn().mockResolvedValue({}),
    sendDraft: vi.fn().mockResolvedValue({ messageId: "sent", threadId: "t2" }),
    sendEmailWithHtml: vi
      .fn()
      .mockResolvedValue({ messageId: "sent", threadId: "t2" }),
    ...chosen,
  } as never);
  vi.mocked(createEmailProvider).mockResolvedValue(other);
  return { home, other };
}

function run(
  home: ReturnType<typeof createMockEmailProvider>,
  input: typeof base | typeof withFiles,
) {
  return executeDurableEmailSend({
    logger: createScopedLogger("test"),
    emailAccountId: "home",
    getEmailProvider: async () => home,
    input,
    provider: "google",
  });
}

describe("executeDurableEmailSend with sendFrom", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    prisma.emailSendOperation.findUnique.mockResolvedValue(null);
    prisma.emailSendOperation.create.mockImplementation((async ({
      data,
    }: {
      data: { payloadHash: string };
    }) => ({
      id: "operation",
      status: EmailSendOperationStatus.PROCESSING,
      ...data,
    })) as never);
    prisma.emailAccount.findUnique.mockImplementation((async ({
      where,
    }: {
      where: { id: string };
    }) =>
      where.id === "home"
        ? { userId: "user" }
        : where.id === "other"
          ? {
              id: "other",
              email: "other@example.com",
              userId: "user",
              account: { provider: "microsoft", disconnectedAt: null },
            }
          : {
              id: where.id,
              email: "x@example.com",
              userId: "someone-else",
              account: { provider: "google", disconnectedAt: null },
            }) as never);
  });

  it("sendFrom survives from form to provider: copy, files, alias, headers, sendDraft", async () => {
    const { home, other } = providers();

    const outcome = await run(home, withFiles);

    expect(outcome.status).toBe("applied");
    expect(createEmailProvider).toHaveBeenCalledWith(
      expect.objectContaining({
        emailAccountId: "other",
        provider: "microsoft",
      }),
    );
    expect(other.createDraft).toHaveBeenCalledWith(
      expect.objectContaining({
        from: "alias@example.com",
        replyHeaders: {
          headerMessageId: "<h@example.com>",
          references: "<r@example.com>",
        },
      }),
    );
    expect(other.addDraftAttachment).toHaveBeenCalledTimes(1);
    expect(other.sendDraft).toHaveBeenCalledWith("copy");
    expect(home.sendDraft).not.toHaveBeenCalled();
    expect(discardComposeDraft).toHaveBeenCalledWith({
      draftId: "home-draft",
      provider: home,
    });
  });

  it("is part of the intent hash", async () => {
    const { home } = providers();
    await run(home, base);
    await run(home, {
      ...base,
      email: { ...base.email, sendFrom: undefined },
    } as never);
    const [first, second] = prisma.emailSendOperation.create.mock.calls.map(
      ([arg]) => arg.data.payloadHash,
    );
    expect(first).not.toBe(second);
  });

  it("refuses another user's mailbox and sends nothing", async () => {
    const { home, other } = providers();
    const outcome = await run(home, {
      ...base,
      email: { ...base.email, sendFrom: { emailAccountId: "stranger" } },
    });
    expect(outcome.status).toBe("rejected");
    expect(other.sendEmailWithHtml).not.toHaveBeenCalled();
    expect(other.createDraft).not.toHaveBeenCalled();
    expect(createEmailProvider).not.toHaveBeenCalled();
  });

  it("copy fails: nothing sent, copy removed, operation released", async () => {
    const { home, other } = providers({
      chosen: {
        addDraftAttachment: vi.fn().mockRejectedValue(new Error("put failed")),
      },
    });
    const outcome = await run(home, withFiles);
    expect(outcome.status).toBe("rejected");
    expect(other.sendDraft).not.toHaveBeenCalled();
    expect(other.deleteDraft).toHaveBeenCalledWith("copy");
    expect(prisma.emailSendOperation.deleteMany).toHaveBeenCalledWith({
      where: { id: "operation" },
    });
  });

  it("answer lost with files: uncertain, copy kept, a repeat does not send", async () => {
    const { home, other } = providers({
      chosen: { sendDraft: vi.fn().mockRejectedValue(new Error("timeout")) },
    });
    expect((await run(home, withFiles)).status).toBe("uncertain");
    expect(other.deleteDraft).not.toHaveBeenCalled();
    expect(prisma.emailSendOperation.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        data: { status: EmailSendOperationStatus.UNCERTAIN },
      }),
    );

    prisma.emailSendOperation.findUnique.mockResolvedValue({
      id: "operation",
      status: EmailSendOperationStatus.UNCERTAIN,
      payloadHash:
        prisma.emailSendOperation.create.mock.calls[0][0].data.payloadHash,
    } as never);
    expect((await run(home, withFiles)).status).toBe("uncertain");
    expect(other.sendDraft).toHaveBeenCalledTimes(1);
    expect(other.createDraft).toHaveBeenCalledTimes(1);
  });

  it("answer lost without files: uncertain, no copy", async () => {
    const { home, other } = providers({
      chosen: {
        sendEmailWithHtml: vi.fn().mockRejectedValue(new Error("timeout")),
      },
    });
    expect((await run(home, base)).status).toBe("uncertain");
    expect(other.createDraft).not.toHaveBeenCalled();
  });

  it("without files sends with the chosen provider; headers travel, home ids don't", async () => {
    const { home, other } = providers();
    const outcome = await run(home, base);
    expect(outcome.status).toBe("applied");
    expect(home.sendEmailWithHtml).not.toHaveBeenCalled();
    expect(other.createDraft).not.toHaveBeenCalled();
    const sent = vi.mocked(other.sendEmailWithHtml).mock.calls[0][0];
    expect(sent.replyToEmail).toEqual({
      headerMessageId: "<h@example.com>",
      references: "<r@example.com>",
    });
    expect(sent.sendFrom).toBeUndefined();
    expect(sent.providerDraftId).toBeUndefined();
  });

  it("sent, then deleting the home draft fails: a repeat only cleans up", async () => {
    const { home, other } = providers();
    vi.mocked(discardComposeDraft).mockRejectedValueOnce(new Error("busy"));
    expect((await run(home, withFiles)).status).toBe("applied");

    prisma.emailSendOperation.findUnique.mockResolvedValue({
      id: "operation",
      status: EmailSendOperationStatus.SENT,
      result: { messageId: "sent" },
      payloadHash:
        prisma.emailSendOperation.create.mock.calls[0][0].data.payloadHash,
    } as never);
    expect((await run(home, withFiles)).status).toBe("already_applied");
    expect(discardComposeDraft).toHaveBeenLastCalledWith({
      draftId: "home-draft",
      provider: home,
    });
    expect(other.sendDraft).toHaveBeenCalledTimes(1);
  });

  it("missing home draft is refused", async () => {
    const { home, other } = providers({ homeFiles: null });
    const outcome = await run(home, withFiles);
    expect(outcome.status).toBe("rejected");
    expect(other.createDraft).not.toHaveBeenCalled();
    expect(other.sendDraft).not.toHaveBeenCalled();
  });

  it("a rate limit removes the copy before the retry", async () => {
    const { home, other } = providers({
      chosen: {
        sendDraft: vi.fn().mockRejectedValue(new Error("rate limited")),
      },
    });
    expect((await run(home, withFiles)).status).toBe("retry");
    expect(other.deleteDraft).toHaveBeenCalledWith("copy");
    expect(prisma.emailSendOperation.deleteMany).toHaveBeenCalled();
  });

  it("a known disconnected mailbox is rejected with the sign-in line", async () => {
    const { home, other } = providers();
    prisma.emailAccount.findUnique.mockImplementation((async ({
      where,
    }: {
      where: { id: string };
    }) =>
      where.id === "home"
        ? { userId: "user" }
        : {
            id: "other",
            email: "other@example.com",
            userId: "user",
            account: { provider: "microsoft", disconnectedAt: new Date() },
          }) as never);
    expect(await run(home, base)).toEqual({
      status: "rejected",
      error: "Sign in to other@example.com again to send from it.",
    });
    expect(other.sendEmailWithHtml).not.toHaveBeenCalled();
  });

  it("a sign-in failure at send is rejected, never blocked_auth", async () => {
    const { home } = providers({
      chosen: {
        sendEmailWithHtml: vi
          .fn()
          .mockRejectedValue(new Error("invalid_grant")),
      },
    });
    expect(await run(home, base)).toEqual({
      status: "rejected",
      error: "Sign in to other@example.com again to send from it.",
    });
  });

  it("a sign-in failure of the home mailbox still blocks home", async () => {
    const { home } = providers({ homeFiles: [file] });
    vi.mocked(home.getDraftAttachments).mockRejectedValue(
      new Error("invalid_grant"),
    );
    expect((await run(home, withFiles)).status).toBe("blocked_auth");
  });

  it("a copy error that is a SafeError keeps its message", async () => {
    const { home } = providers({
      chosen: {
        createDraft: vi.fn().mockRejectedValue(new SafeError("Mailbox full")),
      },
    });
    expect(await run(home, withFiles)).toEqual({
      status: "rejected",
      error: "Mailbox full",
    });
  });
});

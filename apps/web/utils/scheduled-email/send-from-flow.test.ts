import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import prisma from "@/utils/__mocks__/prisma";
import { createMockEmailProvider } from "@/utils/__mocks__/email-provider";
import { createScopedLogger } from "@/utils/logger";
import { createEmailProvider } from "@/utils/email/provider";
import {
  processDueScheduledEmails,
  processScheduledEmail,
  scheduleEmail,
} from "./service";

vi.mock("server-only", () => ({}));
vi.mock("@/utils/prisma");
vi.mock("@/utils/upstash", () => ({ publishToQstashAt: vi.fn() }));
vi.mock("@/utils/email/provider", () => ({ createEmailProvider: vi.fn() }));
vi.mock("@/utils/redis/compose-session-draft", () => ({
  markComposeSessionSent: vi.fn(async () => []),
  getComposeSessionDraftIds: vi.fn(),
  recordComposeSessionDraft: vi.fn(),
}));

const logger = createScopedLogger("send-from-flow");
const planned = new Date("2026-09-05T10:00:00Z");
const sendAt = new Date("2026-09-05T11:00:00Z");
const remindAt = new Date("2026-09-05T12:00:00Z");

type Row = Record<string, unknown> & { status: string };
let scheduled: Row | null;
let operation: Row | null;

function matches(where: Record<string, unknown>, row: Row | null): boolean {
  if (!row) return false;
  if (Array.isArray(where.OR))
    return where.OR.some((branch) => matches(branch, row));
  return (
    (!where.id || where.id === row.id) &&
    (!where.status || where.status === row.status) &&
    (!where.reminderStatus || where.reminderStatus === row.reminderStatus)
  );
}

describe("a scheduled letter sent from another mailbox, from plan to sent", () => {
  afterEach(() => vi.useRealTimers());
  beforeEach(() => {
    vi.resetAllMocks();
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(sendAt);
    scheduled = null;
    operation = null;
    prisma.scheduledEmail.findUnique.mockImplementation(
      (async () => scheduled && { ...scheduled }) as never,
    );
    prisma.scheduledEmail.create.mockImplementation((async ({
      data,
    }: {
      data: object;
    }) => {
      scheduled = {
        id: "sched",
        status: "PENDING",
        createdAt: planned,
        updatedAt: planned,
        processingStartedAt: null,
        executionQueuedAt: null,
        sentAt: null,
        error: null,
        reminderStartedAt: null,
        heldForUndo: false,
        ...data,
      } as Row;
      return { ...scheduled };
    }) as never);
    prisma.scheduledEmail.updateMany.mockImplementation((async ({
      where,
      data,
    }: {
      where: Record<string, unknown>;
      data: object;
    }) => {
      if (!matches(where, scheduled)) return { count: 0 };
      Object.assign(scheduled as Row, data);
      return { count: 1 };
    }) as never);
    prisma.emailSendOperation.findUnique.mockImplementation(
      (async () => operation && { ...operation }) as never,
    );
    prisma.emailSendOperation.findUniqueOrThrow.mockImplementation(
      (async () => ({ ...operation })) as never,
    );
    prisma.emailSendOperation.create.mockImplementation((async ({
      data,
    }: {
      data: object;
    }) => {
      operation = {
        id: "operation",
        status: "PROCESSING",
        processingStartedAt: new Date(),
        result: null,
        ...data,
      };
      return { ...operation };
    }) as never);
    prisma.emailSendOperation.update.mockImplementation((async ({
      data,
    }: {
      data: object;
    }) => {
      Object.assign(operation as Row, data);
      return { ...operation };
    }) as never);
    prisma.emailSendOperation.updateMany.mockImplementation((async ({
      data,
    }: {
      data: object;
    }) => {
      Object.assign(operation as Row, data);
      return { count: 1 };
    }) as never);
    const accounts = {
      account: {
        id: "account",
        email: "me@example.com",
        userId: "user",
        account: { provider: "google", disconnectedAt: null },
      },
      other: {
        id: "other",
        email: "other@example.com",
        userId: "user",
        account: { provider: "microsoft", disconnectedAt: null },
      },
    };
    prisma.emailAccount.findUnique.mockImplementation(
      (async ({ where }: { where: { id: keyof typeof accounts } }) =>
        accounts[where.id] ?? null) as never,
    );
    prisma.emailAccount.findUniqueOrThrow.mockImplementation(
      (async ({ where }: { where: { id: keyof typeof accounts } }) =>
        accounts[where.id]) as never,
    );
  });

  it("copies, sends from the chosen mailbox, stays in the home conversation and reminds in the sent thread", async () => {
    const home = createMockEmailProvider({
      getDraftAttachments: vi.fn(async () => ({
        messageId: "home-draft",
        attachments: [
          {
            id: "f1",
            filename: "a.txt",
            mimeType: "text/plain",
            size: 3,
            disposition: "attachment" as const,
            messageId: "home-draft",
            providerAttachmentId: "pa1",
          },
        ],
      })),
      getAttachment: vi.fn(async () => ({ data: "YWJj", size: 3 })),
      getDraft: vi.fn(async (id: string) => ({ id }) as never),
      getDraftReferenceForMessage: vi.fn(
        async (id: string) => ({ id, version: "1" }) as never,
      ),
      deleteDraft: vi.fn(async () => true),
      getThreadMessages: vi.fn(async () => []),
    } as never);
    const other = createMockEmailProvider({
      name: "microsoft",
      createDraft: vi.fn(async () => ({ id: "copy" })),
      addDraftAttachment: vi.fn(async () => ({ attachmentId: "x" })),
      updateDraft: vi.fn(async () => undefined),
      sendDraft: vi.fn(async () => ({ messageId: "sent", threadId: "t2" })),
      getThreadMessages: vi.fn(async () => []),
    } as never);
    vi.mocked(createEmailProvider).mockImplementation((async ({
      emailAccountId,
    }: {
      emailAccountId: string;
    }) => (emailAccountId === "other" ? other : home)) as never);

    await scheduleEmail(
      "account",
      {
        clientMutationId: "827f1b38-2032-4bfd-bc2c-cbba02746b04",
        threadId: "home-thread",
        messageIds: ["home-message"],
        email: {
          to: "person@example.com",
          subject: "Reply",
          messageHtml: "<p>Hello</p>",
          providerDraftId: "home-draft",
          sendFrom: { emailAccountId: "other" },
        },
        sendAt: sendAt.toISOString(),
        remindAt: remindAt.toISOString(),
      },
      planned,
    );
    expect(createEmailProvider).not.toHaveBeenCalled();

    await processScheduledEmail("sched", logger, sendAt);

    expect(other.sendDraft).toHaveBeenCalledWith("copy");
    expect(home.sendDraft).not.toHaveBeenCalled();
    expect(home.deleteDraft).toHaveBeenCalledWith("home-draft", "1");
    expect(scheduled).toMatchObject({
      status: "SENT",
      threadId: "home-thread",
      payload: { sentFrom: { emailAccountId: "other", threadId: "t2" } },
    });

    // The thread the letter was sent into is read in the mailbox it left from.
    prisma.scheduledEmail.findMany.mockResolvedValue([
      { ...scheduled } as never,
    ]);
    await processDueScheduledEmails(logger, remindAt);
    expect(other.getThreadMessages).toHaveBeenCalledWith("t2");
    expect(home.getThreadMessages).not.toHaveBeenCalled();
    expect(scheduled?.reminderStatus).toBe("COMPLETED");
  });
});

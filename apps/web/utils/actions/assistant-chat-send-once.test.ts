import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import prisma from "@/utils/__mocks__/prisma";
import { createEmailProvider } from "@/utils/email/provider";
import { SafeError } from "@/utils/error";
import { createTestLogger } from "@/__tests__/helpers";
import { mockEmailSendOperationStore } from "@/__tests__/mocks/email-send-operation-store";
import {
  AssistantEmailSendInProgressError,
  AssistantEmailSendUncertainError,
  AssistantEmailSentWithOtherTextError,
  confirmAssistantEmailActionForAccount,
} from "@/utils/actions/assistant-chat-confirmation";
import type { AssistantPendingEmailActionType } from "@/utils/actions/assistant-chat.validation";

vi.mock("@/utils/prisma");
vi.mock("@/utils/email/provider");

const start = new Date("2026-12-01T10:00:00.000Z");
const minutes = (n: number) => new Date(start.getTime() + n * 60 * 1000);
const KEY = "assistant:chat-message-1:tool-1";
const IN_PROGRESS = new AssistantEmailSendInProgressError().message;
const UNCERTAIN = new AssistantEmailSendUncertainError().message;
const OTHER_TEXT = new AssistantEmailSentWithOtherTextError().message;

const kinds = {
  send_email: {
    toolType: "tool-sendEmail",
    pendingAction: {
      to: "friend@example.com",
      subject: "Hello",
      messageHtml: "<p>Hi there</p>",
    },
    sendMethod: "sendEmailWithHtml",
    sentText: (args: any[]) => args[0].messageHtml,
    editedSentText: "Edited text",
    to: "friend@example.com",
    subject: "Hello",
  },
  reply_email: {
    toolType: "tool-replyEmail",
    pendingAction: { messageId: "source-1", content: "Thanks!" },
    sendMethod: "replyToEmail",
    sentText: (args: any[]) => args[1],
    editedSentText: "Edited text",
    to: "sender@example.com",
    subject: "Notes",
  },
  forward_email: {
    toolType: "tool-forwardEmail",
    pendingAction: {
      messageId: "source-1",
      to: "friend@example.com",
      content: "FYI",
    },
    sendMethod: "forwardEmail",
    sentText: (args: any[]) => args[1].content,
    editedSentText: "Edited text",
    to: "friend@example.com",
    subject: "Notes",
  },
} as const;

let sendOperations: ReturnType<typeof mockEmailSendOperationStore>;
let chat: ReturnType<typeof mockChatMessage>;
let provider: ReturnType<typeof mockProvider>;

describe.each(
  Object.keys(kinds) as AssistantPendingEmailActionType[],
)("confirming %s", (actionType) => {
  const kind = kinds[actionType];
  const sends = () => provider[kind.sendMethod].mock.calls.length;
  const confirm = (
    extra: { contentOverride?: string; chatMessageId?: string } = {},
  ) =>
    confirmAssistantEmailActionForAccount({
      chatId: "chat-1",
      chatMessageId: "chat-message-1",
      toolCallId: "tool-1",
      actionType,
      emailAccountId: "ea_1",
      provider: "google",
      logger: createTestLogger(),
      ...extra,
    });
  const output = () => chat.message.parts[0].output;
  const seedOperation = (row: Record<string, unknown>) =>
    sendOperations.rows.push({
      id: "operation-seeded",
      createdAt: start,
      updatedAt: start,
      clientMutationId: KEY,
      payloadHash: "hash-of-another-text",
      status: "PROCESSING",
      processingStartedAt: start,
      result: { stage: "copy" },
      emailAccountId: "ea_1",
      ...row,
    } as never);

  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(start);
    sendOperations = mockEmailSendOperationStore(prisma as never);
    chat = mockChatMessage(buildPart(actionType));
    provider = mockProvider();
    vi.mocked(createEmailProvider).mockResolvedValue(provider as never);
    prisma.emailAccount.findUnique.mockResolvedValue({
      name: "Owner",
      email: "owner@example.com",
    } as never);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("sends once, records SENT and confirms the chat message", async () => {
    const result = await confirm();

    expect(result.confirmationState).toBe("confirmed");
    expect(sends()).toBe(1);
    expect(sendOperations.rows).toMatchObject([
      {
        clientMutationId: KEY,
        status: "SENT",
        result: { messageId: "sent-1" },
      },
    ]);
    expect(output().confirmationState).toBe("confirmed");
    expect(output().confirmationProcessingAt).toBeUndefined();
  });

  it("sends once when two confirmations arrive at once", async () => {
    const results = await Promise.allSettled([confirm(), confirm()]);

    expect(sends()).toBe(1);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect(
      results.flatMap((r) =>
        r.status === "rejected" ? [r.reason.message] : [],
      ),
    ).toEqual([IN_PROGRESS]);
  });

  it("answers from a SENT record without a provider and saves the chat message", async () => {
    const payloadHash = await hashOfFirstClaim();
    chat.setOutput({
      confirmationState: "processing",
      confirmationProcessingAt: minutes(-1).toISOString(),
    });
    seedOperation({
      status: "SENT",
      payloadHash,
      result: { messageId: "recorded-1", threadId: "thread-9" },
    });

    const result = await confirm();

    expect(createEmailProvider).not.toHaveBeenCalled();
    expect(result.confirmationResult).toMatchObject({
      actionType,
      messageId: "recorded-1",
      threadId: "thread-9",
      to: kind.to,
      subject: kind.subject,
    });
    expect(output().confirmationState).toBe("confirmed");
  });

  it("answers confirmed when the mail left but the chat message cannot be saved, and the next confirmation repairs it", async () => {
    chat.failWrites(
      (parts) => parts[0].output.confirmationState === "confirmed",
    );

    const first = await confirm();
    expect(first.confirmationState).toBe("confirmed");
    expect(output().confirmationState).toBe("processing");

    chat.failWrites(() => false);
    const second = await confirm();

    expect(second.confirmationState).toBe("confirmed");
    expect(output().confirmationState).toBe("confirmed");
    expect(sends()).toBe(1);
  });

  it("answers uncertain for an UNCERTAIN record and keeps the mark", async () => {
    chat.setOutput({
      confirmationState: "processing",
      confirmationProcessingAt: minutes(-10).toISOString(),
    });
    seedOperation({ status: "UNCERTAIN" });

    await expect(confirm()).rejects.toThrow(UNCERTAIN);
    expect(sends()).toBe(0);
    expect(output().confirmationState).toBe("processing");
  });

  it("clears the mark and releases the record when the provider refused, so a later confirmation sends", async () => {
    provider.failNext(
      Object.assign(new Error("Send as denied"), {
        statusCode: 403,
        body: JSON.stringify({ error: { message: "Send as denied" } }),
      }),
    );

    await expect(confirm()).rejects.toThrow("Send as denied");
    expect(output().confirmationState).toBe("pending");
    expect(sendOperations.rows).toHaveLength(0);

    await confirm();
    expect(sends()).toBe(2);
    expect(sendOperations.rows).toMatchObject([{ status: "SENT" }]);
  });

  it("clears the mark and releases the record when the provider cannot be created", async () => {
    vi.mocked(createEmailProvider).mockRejectedValueOnce(
      new SafeError("Reconnect your account"),
    );

    await expect(confirm()).rejects.toThrow();
    expect(output().confirmationState).toBe("pending");
    expect(sendOperations.rows).toHaveLength(0);
    expect(sends()).toBe(0);
  });

  it("keeps the record in stage copy when the mark cannot be cleared, and a confirmation after the lease sends once", async () => {
    provider.failNext(new SafeError("Sending is disabled"));
    chat.failWrites((parts) => parts[0].output.confirmationState === "pending");

    await expect(confirm()).rejects.toThrow();
    expect(sendOperations.rows).toMatchObject([
      { status: "PROCESSING", result: { stage: "copy" } },
    ]);

    chat.failWrites(() => false);
    vi.setSystemTime(minutes(1));
    await expect(confirm()).rejects.toThrow(IN_PROGRESS);

    vi.setSystemTime(minutes(3));
    const result = await confirm();
    expect(result.confirmationState).toBe("confirmed");
    expect(sends()).toBe(2);
    expect(provider.accepted).toBe(1);
  });

  it("answers uncertain for an unclear provider error, keeps the mark and never sends again", async () => {
    provider.failNext(new Error("socket hang up"));

    await expect(confirm()).rejects.toThrow(UNCERTAIN);
    expect(output().confirmationState).toBe("processing");
    expect(sendOperations.rows).toMatchObject([{ status: "UNCERTAIN" }]);

    vi.setSystemTime(minutes(10));
    await expect(confirm()).rejects.toThrow(UNCERTAIN);
    expect(sends()).toBe(1);
  });

  it.each([
    ["in progress", 1, IN_PROGRESS],
    ["uncertain", 6, UNCERTAIN],
  ])("answers %s for an old mark without a record and creates none", async (_name, age, message) => {
    chat.setOutput({
      confirmationState: "processing",
      confirmationProcessingAt: minutes(-age).toISOString(),
    });

    await expect(confirm()).rejects.toThrow(message);
    expect(sendOperations.rows).toHaveLength(0);
    expect(createEmailProvider).not.toHaveBeenCalled();
  });

  it("sends once when a stop after the mark is confirmed again at 3 minutes", async () => {
    const payloadHash = await hashOfFirstClaim();
    chat.setOutput({
      confirmationState: "processing",
      confirmationProcessingAt: start.toISOString(),
    });
    seedOperation({ payloadHash });
    vi.setSystemTime(minutes(3));

    const result = await confirm();

    expect(result.confirmationState).toBe("confirmed");
    expect(sends()).toBe(1);
  });

  it("releases a new record and answers in progress when the mark cannot be written", async () => {
    chat.failWrites(
      (parts) => parts[0].output.confirmationState === "processing",
    );

    await expect(confirm()).rejects.toThrow(IN_PROGRESS);
    expect(sendOperations.rows).toHaveLength(0);
    expect(sends()).toBe(0);
  });

  it("clears a mark whose write was stored but answered with an error, releases the record, and the next confirmation sends once", async () => {
    let once = true;
    chat.failAfterWrites((parts) => {
      if (!(once && parts[0].output.confirmationState === "processing"))
        return false;
      once = false;
      return true;
    });

    await expect(confirm()).rejects.toThrow(IN_PROGRESS);
    expect(output().confirmationState).toBe("pending");
    expect(output().confirmationProcessingAt).toBeUndefined();
    expect(sendOperations.rows).toHaveLength(0);
    expect(sends()).toBe(0);

    const result = await confirm();
    expect(result.confirmationState).toBe("confirmed");
    expect(sends()).toBe(1);
  });

  it("keeps the record in stage copy when a mark whose write failed cannot be cleared either, and a confirmation after the lease sends once", async () => {
    let once = true;
    chat.failAfterWrites((parts) => {
      if (!(once && parts[0].output.confirmationState === "processing"))
        return false;
      once = false;
      return true;
    });
    chat.failWrites((parts) => parts[0].output.confirmationState === "pending");

    await expect(confirm()).rejects.toThrow(IN_PROGRESS);
    expect(output().confirmationState).toBe("processing");
    expect(sendOperations.rows).toMatchObject([
      { status: "PROCESSING", result: { stage: "copy" } },
    ]);
    expect(sends()).toBe(0);

    chat.failWrites(() => false);
    vi.setSystemTime(minutes(3));
    const result = await confirm();
    expect(result.confirmationState).toBe("confirmed");
    expect(sends()).toBe(1);
    await expect(confirm()).resolves.toMatchObject({
      confirmationState: "confirmed",
    });
    expect(sends()).toBe(1);
  });

  it("answers confirmed when the mark cannot be written because another confirmation finished", async () => {
    chat.failWrites((parts) => {
      if (parts[0].output.confirmationState !== "processing") return false;
      chat.setOutput({
        confirmationState: "confirmed",
        confirmationResult: {
          actionType,
          messageId: "other-1",
          confirmedAt: start.toISOString(),
        },
      });
      return true;
    });

    const result = await confirm();

    expect(result.confirmationResult).toMatchObject({ messageId: "other-1" });
    expect(sends()).toBe(0);
  });

  it("keeps the edited text beside the mark while sending and removes it with the mark", async () => {
    let seen: unknown;
    provider.onSend(() => {
      seen = output().confirmationProcessingContent;
    });

    await confirm({ contentOverride: "Edited text" });

    expect(seen).toBe("Edited text");
    expect(kind.sentText(provider[kind.sendMethod].mock.calls[0])).toContain(
      kind.editedSentText,
    );
    expect(output().confirmationProcessingContent).toBeUndefined();
  });

  describe("with other text than first claimed", () => {
    it("takes over an expired record that had not sent with the new text", async () => {
      seedOperation({ processingStartedAt: minutes(-3) });

      await confirm({ contentOverride: "Edited text" });

      expect(sends()).toBe(1);
      expect(kind.sentText(provider[kind.sendMethod].mock.calls[0])).toContain(
        kind.editedSentText,
      );
      expect(sendOperations.rows[0].payloadHash).not.toBe(
        "hash-of-another-text",
      );
    });

    it("answers in progress while the first attempt's lease runs", async () => {
      seedOperation({ processingStartedAt: minutes(-1) });

      await expect(confirm({ contentOverride: "Edited text" })).rejects.toThrow(
        IN_PROGRESS,
      );
      expect(sends()).toBe(0);
    });

    it("answers uncertain for an UNCERTAIN record", async () => {
      seedOperation({ status: "UNCERTAIN" });

      await expect(confirm({ contentOverride: "Edited text" })).rejects.toThrow(
        UNCERTAIN,
      );
      expect(sends()).toBe(0);
    });

    it("saves the text that was sent and answers that the draft already went out", async () => {
      chat.setOutput({
        confirmationState: "processing",
        confirmationProcessingAt: minutes(-1).toISOString(),
        confirmationProcessingContent: "First text",
      });
      seedOperation({
        status: "SENT",
        result: { messageId: "recorded-1", threadId: "thread-9" },
      });

      await expect(confirm({ contentOverride: "Edited text" })).rejects.toThrow(
        OTHER_TEXT,
      );
      expect(output().confirmationState).toBe("confirmed");
      expect(JSON.stringify(output().pendingAction)).toContain("First text");
      expect(sends()).toBe(0);
    });

    it("answers that a confirmed draft went out with other text", async () => {
      await confirm();

      await expect(confirm({ contentOverride: "Edited text" })).rejects.toThrow(
        OTHER_TEXT,
      );
      await expect(confirm()).resolves.toMatchObject({
        confirmationState: "confirmed",
      });
      expect(sends()).toBe(1);
    });
  });

  it("keys the record by the chat message that was found, not the requested id", async () => {
    await confirm({ chatMessageId: "stale-id" });

    expect(sendOperations.rows[0].clientMutationId).toBe(KEY);
  });

  it("refuses a draft of another mailbox before reading the record", async () => {
    chat.setOutput({ emailAccountId: "other-mailbox" });

    await expect(confirm()).rejects.toThrow("Prepare the draft again");
    expect(prisma.emailSendOperation.findUnique).not.toHaveBeenCalled();
    expect(sendOperations.rows).toHaveLength(0);
  });

  // The hash a confirmation without an edit claims with, read from a claim.
  async function hashOfFirstClaim() {
    const probe = mockEmailSendOperationStore(prisma as never);
    const saved = structuredClone(chat.message);
    // An unclear error keeps the record, so its hash can be read.
    provider.failNext(new Error("probe"));
    await confirm().catch(() => {});
    const hash = probe.rows[0]?.payloadHash ?? "";
    sendOperations = mockEmailSendOperationStore(prisma as never);
    Object.assign(chat.message, saved);
    provider[kind.sendMethod].mockClear();
    vi.mocked(createEmailProvider).mockClear();
    return hash;
  }
});

function buildPart(actionType: AssistantPendingEmailActionType) {
  const kind = kinds[actionType];
  return {
    type: kind.toolType,
    toolCallId: "tool-1",
    state: "output-available",
    output: {
      success: true,
      actionType,
      requiresConfirmation: true,
      confirmationState: "pending",
      emailAccountId: "ea_1",
      pendingAction: kind.pendingAction,
      ...(actionType === "send_email"
        ? {}
        : {
            reference: {
              messageId: "source-1",
              threadId: "thread-1",
              from: "sender@example.com",
              subject: "Notes",
            },
          }),
    },
  };
}

function mockChatMessage(part: ReturnType<typeof buildPart>) {
  const message = {
    id: "chat-message-1",
    chatId: "chat-1",
    role: "assistant",
    updatedAt: new Date(start),
    parts: [part] as any[],
  };
  let failWrite: (parts: any[]) => boolean = () => false;
  // A write that is stored but answers with an error, as when the connection
  // drops after the database committed it.
  let failAfterWrite: (parts: any[]) => boolean = () => false;
  prisma.chatMessage.findFirst.mockImplementation((async ({ where }: any) =>
    where.id === message.id ? structuredClone(message) : null) as never);
  prisma.chatMessage.findMany.mockImplementation((async () => [
    structuredClone(message),
  ]) as never);
  prisma.chatMessage.updateMany.mockImplementation((async ({
    where,
    data,
  }: any) => {
    if (failWrite(data.parts)) throw new Error("database unavailable");
    if (
      where.id !== message.id ||
      where.updatedAt.getTime() !== message.updatedAt.getTime()
    )
      return { count: 0 };
    message.parts = data.parts;
    message.updatedAt = new Date(message.updatedAt.getTime() + 1);
    if (failAfterWrite(data.parts)) throw new Error("connection lost");
    return { count: 1 };
  }) as never);
  return {
    message,
    failWrites: (fn: (parts: any[]) => boolean) => {
      failWrite = fn;
    },
    failAfterWrites: (fn: (parts: any[]) => boolean) => {
      failAfterWrite = fn;
    },
    setOutput: (patch: Record<string, unknown>) => {
      message.parts = [
        {
          ...message.parts[0],
          output: { ...message.parts[0].output, ...patch },
        },
      ];
      message.updatedAt = new Date(message.updatedAt.getTime() + 1);
    },
  };
}

function mockProvider() {
  let failure: unknown;
  let onSend: () => void = () => {};
  const state = { accepted: 0 };
  // Each send finishes its HTML first, as the providers do before sending.
  const run = async (finish?: (html: string) => Promise<string>) => {
    await finish?.("<p>body</p>");
    onSend();
    if (failure !== undefined) {
      const error = failure;
      failure = undefined;
      throw error;
    }
    state.accepted++;
  };
  return {
    name: "google" as const,
    get accepted() {
      return state.accepted;
    },
    failNext: (error: unknown) => {
      failure = error;
    },
    onSend: (fn: () => void) => {
      onSend = fn;
    },
    getMessage: vi.fn(async () => ({
      id: "source-1",
      threadId: "thread-1",
      subject: "Notes",
      headers: { from: "sender@example.com", subject: "Notes" },
    })),
    getSentMessageIds: vi.fn(async () => ({ messages: [] })),
    sendEmailWithHtml: vi.fn(async () => {
      await run();
      return { messageId: "sent-1", threadId: "thread-new" };
    }),
    replyToEmail: vi.fn(
      async (_message: unknown, _content: string, options: any) => {
        await run(options?.finishHtml);
        return { messageId: "sent-1" };
      },
    ),
    forwardEmail: vi.fn(async (_message: unknown, options: any) => {
      await run(options?.finishHtml);
      return { messageId: "sent-1" };
    }),
  };
}

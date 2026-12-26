import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  determineConversationStatus,
  updateThreadTrackers,
} from "@/utils/reply-tracker/handle-conversation-status";
import { aiDetermineThreadStatus } from "@/utils/ai/reply/determine-thread-status";
import { getEmailAccount, getMockMessage } from "@/__tests__/helpers";
import {
  GroupItemType,
  SystemType,
  ThreadTrackerType,
} from "@/generated/prisma/enums";
import prisma from "@/utils/__mocks__/prisma";

vi.mock("@/utils/prisma");
vi.mock("@/utils/ai/reply/determine-thread-status");

describe("determineConversationStatus", () => {
  const emailAccount = getEmailAccount();
  const conversationRules = [
    { id: "rule-fyi", systemType: SystemType.FYI, enabled: true },
  ] as any;
  const provider = {
    getThreadMessages: vi.fn(),
    isSentMessage: vi.fn((message: { headers: { from: string } }) =>
      message.headers.from.includes(emailAccount.email),
    ),
    getSendAsAddresses: vi.fn(),
  };

  const inbound = getMockMessage({
    id: "inbound-1",
    from: "sender@example.com",
    to: emailAccount.email,
  });

  function run() {
    return determineConversationStatus({
      conversationRules,
      message: inbound as any,
      emailAccount,
      provider: provider as any,
      modelType: "default",
    });
  }

  beforeEach(() => {
    vi.clearAllMocks();
    provider.getSendAsAddresses.mockResolvedValue([]);
    vi.mocked(aiDetermineThreadStatus).mockResolvedValue({
      status: SystemType.FYI,
      rationale: "Informational",
    });
  });

  it("ignores a trailing filing assistant message", async () => {
    const filingNotification = getMockMessage({
      id: "filing-1",
      from: `Inbox Zero Assistant <${emailAccount.email}>`,
      to: emailAccount.email,
      subject: "✓ Filed Receipt.pdf",
    });
    provider.getThreadMessages.mockResolvedValue([inbound, filingNotification]);

    const result = await run();

    const args = vi.mocked(aiDetermineThreadStatus).mock.calls[0][0];
    expect(args.threadMessages.map((m) => m.id)).toEqual(["inbound-1"]);
    expect(args.userSentLastEmail).toBe(false);
    expect(result.rule?.id).toBe("rule-fyi");
  });

  it("keeps an ordinary trailing message from the user", async () => {
    const userReply = getMockMessage({
      id: "reply-1",
      from: emailAccount.email,
      to: "sender@example.com",
      subject: "Re: Test",
    });
    provider.getThreadMessages.mockResolvedValue([inbound, userReply]);

    await run();

    const args = vi.mocked(aiDetermineThreadStatus).mock.calls[0][0];
    expect(args.threadMessages.map((m) => m.id)).toEqual([
      "inbound-1",
      "reply-1",
    ]);
    expect(args.userSentLastEmail).toBe(true);
  });

  it("skips status determination when only assistant messages remain", async () => {
    provider.getThreadMessages.mockResolvedValue([
      getMockMessage({
        id: "filing-1",
        from: emailAccount.email,
        to: emailAccount.email,
        subject: "📄 Where should I file Contract.pdf?",
      }),
    ]);

    const result = await run();

    expect(aiDetermineThreadStatus).not.toHaveBeenCalled();
    expect(result.rule).toBeNull();
  });

  it("treats a trailing message from a send-as alias as the user's", async () => {
    provider.getSendAsAddresses.mockResolvedValue([
      { email: emailAccount.email, isDefault: true },
      { email: "Studio@Example.com", isDefault: false },
    ]);
    const aliasReply = getMockMessage({
      id: "alias-reply-1",
      from: "Studio <studio@example.com>",
      to: "sender@example.com",
      subject: "Re: Test",
    });
    provider.getThreadMessages.mockResolvedValue([inbound, aliasReply]);

    await run();

    const args = vi.mocked(aiDetermineThreadStatus).mock.calls[0][0];
    expect(args.userSentLastEmail).toBe(true);
  });

  it("still determines status when send-as addresses can't be loaded", async () => {
    provider.getSendAsAddresses.mockRejectedValue(new Error("Forbidden"));
    const aliasReply = getMockMessage({
      id: "alias-reply-1",
      from: "studio@example.com",
      to: "sender@example.com",
      subject: "Re: Test",
    });
    provider.getThreadMessages.mockResolvedValue([inbound, aliasReply]);

    const result = await run();

    const args = vi.mocked(aiDetermineThreadStatus).mock.calls[0][0];
    expect(args.userSentLastEmail).toBe(false);
    expect(result.rule?.id).toBe("rule-fyi");
  });

  it("skips a status whose rule excludes the sender", async () => {
    provider.getThreadMessages.mockResolvedValue([inbound]);
    vi.mocked(aiDetermineThreadStatus).mockResolvedValue({
      status: SystemType.TO_REPLY,
      rationale: "Asks a question",
    });
    prisma.groupItem.findMany.mockResolvedValue([
      {
        type: GroupItemType.FROM,
        value: "@example.com",
        exclude: true,
      },
    ] as any);

    const result = await determineConversationStatus({
      conversationRules: [
        {
          id: "rule-to-reply",
          systemType: SystemType.TO_REPLY,
          enabled: true,
          groupId: "group-to-reply",
        },
      ] as any,
      message: inbound as any,
      emailAccount,
      provider: provider as any,
      modelType: "default",
    });

    expect(prisma.groupItem.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { groupId: "group-to-reply" } }),
    );
    expect(result.rule).toBeNull();
  });

  it("keeps a status whose rule excludes other senders", async () => {
    provider.getThreadMessages.mockResolvedValue([inbound]);
    vi.mocked(aiDetermineThreadStatus).mockResolvedValue({
      status: SystemType.TO_REPLY,
      rationale: "Asks a question",
    });
    prisma.groupItem.findMany.mockResolvedValue([
      {
        type: GroupItemType.FROM,
        value: "other@example.org",
        exclude: true,
      },
    ] as any);

    const result = await determineConversationStatus({
      conversationRules: [
        {
          id: "rule-to-reply",
          systemType: SystemType.TO_REPLY,
          enabled: true,
          groupId: "group-to-reply",
        },
      ] as any,
      message: inbound as any,
      emailAccount,
      provider: provider as any,
      modelType: "default",
    });

    expect(result.rule?.id).toBe("rule-to-reply");
  });

  it("skips a status whose rule has a static condition the message fails", async () => {
    provider.getThreadMessages.mockResolvedValue([inbound]);
    vi.mocked(aiDetermineThreadStatus).mockResolvedValue({
      status: SystemType.TO_REPLY,
      rationale: "Asks a question",
    });

    const result = await determineConversationStatus({
      conversationRules: [
        {
          id: "rule-to-reply",
          systemType: SystemType.TO_REPLY,
          enabled: true,
          instructions: "Emails I need to respond to",
          from: "@other.example",
          conditionalOperator: "AND",
        },
      ] as any,
      message: inbound as any,
      emailAccount,
      provider: provider as any,
      modelType: "default",
    });

    expect(result.rule).toBeNull();
  });

  it("keeps a status whose rule has a static condition the message meets", async () => {
    provider.getThreadMessages.mockResolvedValue([inbound]);
    vi.mocked(aiDetermineThreadStatus).mockResolvedValue({
      status: SystemType.TO_REPLY,
      rationale: "Asks a question",
    });

    const result = await determineConversationStatus({
      conversationRules: [
        {
          id: "rule-to-reply",
          systemType: SystemType.TO_REPLY,
          enabled: true,
          instructions: "Emails I need to respond to",
          from: "@example.com",
          conditionalOperator: "AND",
        },
      ] as any,
      message: inbound as any,
      emailAccount,
      provider: provider as any,
      modelType: "default",
    });

    expect(result.rule?.id).toBe("rule-to-reply");
  });
});

describe("updateThreadTrackers", () => {
  const input = {
    emailAccountId: "account-1",
    threadId: "thread-1",
    messageId: "message-1",
    sentAt: new Date("2026-01-01T00:00:00Z"),
  };

  beforeEach(() => {
    vi.clearAllMocks();
    prisma.threadTracker.updateMany.mockResolvedValue({ count: 1 });
  });

  it("resolves every open entry of the conversation by default", async () => {
    await updateThreadTrackers({ ...input, status: SystemType.FYI });
    expect(prisma.threadTracker.updateMany).toHaveBeenCalledWith({
      where: {
        emailAccountId: "account-1",
        threadId: "thread-1",
        resolved: false,
      },
      data: { resolved: true },
    });
  });

  it("keeps open AWAITING entries open for automatic mail, and resolves the rest", async () => {
    await updateThreadTrackers({
      ...input,
      status: SystemType.FYI,
      keepAwaiting: true,
    });
    expect(prisma.threadTracker.updateMany).toHaveBeenCalledWith({
      where: {
        emailAccountId: "account-1",
        threadId: "thread-1",
        resolved: false,
        type: { not: ThreadTrackerType.AWAITING },
      },
      data: { resolved: true },
    });
    expect(prisma.threadTracker.upsert).not.toHaveBeenCalled();
  });

  it("creates NEEDS_REPLY for automatic mail labelled To Reply", async () => {
    await updateThreadTrackers({
      ...input,
      status: SystemType.TO_REPLY,
      keepAwaiting: true,
    });
    expect(prisma.threadTracker.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        create: expect.objectContaining({
          type: ThreadTrackerType.NEEDS_REPLY,
        }),
      }),
    );
  });
});

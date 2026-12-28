import { Chat, type Thread } from "chat";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import prisma from "@/utils/__mocks__/prisma";
import {
  AssistantEmailSendInProgressError,
  AssistantEmailSendUncertainError,
  AssistantEmailSentWithOtherTextError,
  confirmAssistantEmailActionForAccount,
} from "@/utils/actions/assistant-chat-confirmation";
import {
  buildPendingEmailConfirmationCard,
  getMessagingChatSdkBot,
} from "@/utils/messaging/chat-sdk/bot";

vi.mock("@/utils/prisma");
vi.mock("@/env", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/env")>();
  return { env: { ...original.env, REDIS_URL: undefined } };
});
vi.mock("@/utils/messaging/chat-sdk/adapters", () => ({
  getMessagingAdapterRegistry: () => ({ adapters: {}, typedAdapters: {} }),
}));
vi.mock(
  "@/utils/actions/assistant-chat-confirmation",
  async (importOriginal) => ({
    ...(await importOriginal<
      typeof import("@/utils/actions/assistant-chat-confirmation")
    >()),
    confirmAssistantEmailActionForAccount: vi.fn(),
  }),
);

const CHAT_ID = "telegram-chat-demo";
const CHAT_MESSAGE_ID = "chat-message-demo";
const TOOL_CALL_ID = "tool-call-demo";
const INVALID_TEXT =
  "That action is invalid or expired. Ask me to prepare the email again.";

type ActionHandler = Parameters<Chat["onAction"]>[1];

describe("pending email Send button", () => {
  let onPendingEmailAction: ActionHandler;

  beforeEach(() => {
    vi.clearAllMocks();
    global.inboxZeroMessagingChatSdk = undefined;
    const actionSpy = vi.spyOn(Chat.prototype, "onAction");
    getMessagingChatSdkBot();
    onPendingEmailAction = actionSpy.mock.calls[0][1] as ActionHandler;

    prisma.chat.findUnique.mockResolvedValue({
      id: CHAT_ID,
      emailAccountId: "email-account-demo",
    } as never);
    prisma.messagingChannel.findFirst.mockResolvedValue({
      id: "messaging-channel-demo",
    } as never);
    prisma.emailAccount.findUnique.mockResolvedValue({
      email: "user@example.com",
      account: { provider: "google" },
    } as never);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    global.inboxZeroMessagingChatSdk = undefined;
  });

  it("confirms a draft that is already processing instead of calling the button expired", async () => {
    mockStoredDraft("processing");
    vi.mocked(confirmAssistantEmailActionForAccount).mockRejectedValue(
      new AssistantEmailSendInProgressError(),
    );
    const { event, post } = createActionEvent(getSendButtonToken());

    await onPendingEmailAction(event);

    expect(confirmAssistantEmailActionForAccount).toHaveBeenCalledWith(
      expect.objectContaining({
        chatId: CHAT_ID,
        chatMessageId: CHAT_MESSAGE_ID,
        toolCallId: TOOL_CALL_ID,
        actionType: "send_email",
      }),
    );
    expect(post).not.toHaveBeenCalledWith(INVALID_TEXT);
  });

  it.each([
    ["in progress", AssistantEmailSendInProgressError],
    ["uncertain", AssistantEmailSendUncertainError],
    ["sent with other text", AssistantEmailSentWithOtherTextError],
  ] as const)("posts the %s message when a second press cannot send again", async (_, ErrorClass) => {
    mockStoredDraft("processing");
    vi.mocked(confirmAssistantEmailActionForAccount).mockRejectedValue(
      new ErrorClass(),
    );
    const { event, post } = createActionEvent(getSendButtonToken());

    await onPendingEmailAction(event);

    expect(post).toHaveBeenCalledOnce();
    expect(post).toHaveBeenCalledWith(new ErrorClass().message);
  });

  it("replaces the card with the sent card when a confirmed draft is pressed again", async () => {
    mockStoredDraft("confirmed");
    vi.mocked(confirmAssistantEmailActionForAccount).mockResolvedValue({
      confirmationResult: {
        messageId: "message-demo",
        threadId: "thread-demo",
      },
    } as never);
    const { event, post, editMessage } = createActionEvent(
      getSendButtonToken(),
    );

    await onPendingEmailAction(event);

    expect(confirmAssistantEmailActionForAccount).toHaveBeenCalledWith(
      expect.objectContaining({
        chatMessageId: CHAT_MESSAGE_ID,
        toolCallId: TOOL_CALL_ID,
      }),
    );
    expect(editMessage).toHaveBeenCalledWith(
      "telegram:123",
      "card-message-demo",
      expect.objectContaining({ title: "Email sent" }),
    );
    expect(post).not.toHaveBeenCalled();
  });

  it("keeps the generic retry message for other confirmation failures", async () => {
    mockStoredDraft("processing");
    vi.mocked(confirmAssistantEmailActionForAccount).mockRejectedValue(
      new Error("Demo provider failure"),
    );
    const { event, post } = createActionEvent(getSendButtonToken());

    await onPendingEmailAction(event);

    expect(post).toHaveBeenCalledWith(
      "I couldn't send that draft. Please try again.",
    );
  });

  it.each([
    "pending",
    "processing",
    "confirmed",
  ])("answers invalid or expired when the token matches no %s draft", async (state) => {
    mockStoredDraft(state);
    const { event, post } = createActionEvent(
      getSendButtonToken("other-tool-call"),
    );

    await onPendingEmailAction(event);

    expect(confirmAssistantEmailActionForAccount).not.toHaveBeenCalled();
    expect(post).toHaveBeenCalledWith(INVALID_TEXT);
  });
});

function getDraftPart(confirmationState: string, toolCallId = TOOL_CALL_ID) {
  return {
    type: "tool-sendEmail" as const,
    state: "output-available" as const,
    toolCallId,
    output: {
      confirmationState,
      pendingAction: {
        to: "recipient@example.com",
        subject: "Demo subject",
        messageHtml: "<p>Demo body</p>",
      },
    },
  };
}

function mockStoredDraft(confirmationState: string) {
  const parts = [getDraftPart(confirmationState)];
  prisma.chatMessage.findMany.mockResolvedValue([
    { id: CHAT_MESSAGE_ID, parts },
  ] as never);
  prisma.chatMessage.findFirst.mockResolvedValue({ parts } as never);
}

function getSendButtonToken(toolCallId = TOOL_CALL_ID) {
  const card = buildPendingEmailConfirmationCard({
    chatMessageId: CHAT_MESSAGE_ID,
    part: getDraftPart("pending", toolCallId),
    provider: "telegram",
  });
  const actions = card.children.at(-1);
  if (actions?.type !== "actions") throw new Error("Missing Send button");
  const button = actions.children[0];
  if (button.type !== "button" || !button.value) {
    throw new Error("Missing Send button value");
  }
  return button.value;
}

function createActionEvent(value: string) {
  const post = vi.fn().mockResolvedValue({ id: "feedback-message" });
  const editMessage = vi.fn().mockResolvedValue(undefined);
  const thread = {
    id: "telegram:123",
    adapter: { name: "telegram" },
    isDM: true,
    post,
  } as unknown as Thread;
  const event = {
    actionId: "pending_email_confirm",
    value,
    thread,
    threadId: "telegram:123",
    messageId: "card-message-demo",
    user: { userId: "telegram-user-demo" },
    adapter: { name: "telegram", editMessage },
    raw: { message: { chat: { id: 123 } } },
  } as unknown as Parameters<ActionHandler>[0];
  return { event, post, editMessage };
}

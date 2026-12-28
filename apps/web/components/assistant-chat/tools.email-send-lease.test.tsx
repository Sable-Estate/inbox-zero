/** @vitest-environment jsdom */

import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/utils/actions/assistant-chat", () => ({
  confirmAssistantCreateRule: vi.fn(),
  confirmAssistantEmailAction: vi.fn(),
  confirmAssistantSaveMemory: vi.fn(),
}));
vi.mock("@/utils/actions/rule", () => ({
  deleteRuleAction: vi.fn(),
  toggleRuleAction: vi.fn(),
}));
vi.mock("@/utils/actions/mail-split", () => ({
  deleteMailSplitAction: vi.fn(),
}));
vi.mock("next-safe-action/hooks", () => ({
  useAction: vi.fn(),
}));
vi.mock("@/providers/EmailAccountProvider", () => ({
  useAccount: () => ({
    emailAccountId: "ea_1",
    provider: "google",
    userEmail: "owner@example.com",
  }),
}));
vi.mock("@/providers/ChatProvider", () => ({
  useChat: () => ({
    chatId: "chat-1",
    persistedMessageIds: new Set(["chat-message-1"]),
  }),
}));
vi.mock("nuqs", () => ({
  useQueryState: vi.fn(),
}));
vi.mock("@/app/(app)/[emailAccountId]/assistant/RuleDialog", () => ({
  RuleDialog: () => null,
}));
vi.mock("@/hooks/useDialogState", () => ({
  useDialogState: vi.fn(),
}));
vi.mock("@/components/assistant-chat/inline-email-card", () => ({
  InlineEmailCard: () => null,
}));

import {
  ForwardEmailResult,
  ReplyEmailResult,
  SendEmailResult,
} from "@/components/assistant-chat/tools";

const cards = [
  [
    "send",
    SendEmailResult,
    "send_email",
    {
      to: "friend@example.com",
      subject: "Hello",
      messageHtml: "<p>Hi</p>",
    },
  ],
  [
    "reply",
    ReplyEmailResult,
    "reply_email",
    { messageId: "m1", content: "Thanks" },
  ],
  [
    "forward",
    ForwardEmailResult,
    "forward_email",
    { messageId: "m1", to: "friend@example.com", content: "FYI" },
  ],
] as const;

describe("email confirmation card while a send is marked", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    vi.setSystemTime(new Date("2026-12-01T10:00:00.000Z"));
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
  });

  it.each(
    cards,
  )("keeps %s disabled for 5 minutes, then offers Send again", (_name, Card, actionType, pendingAction) => {
    render(
      <Card
        output={{
          success: true,
          actionType,
          requiresConfirmation: true,
          confirmationState: "processing",
          confirmationProcessingAt: new Date(
            Date.now() - 4 * 60 * 1000,
          ).toISOString(),
          emailAccountId: "ea_1",
          pendingAction,
        }}
        chatMessageId="chat-message-1"
        toolCallId="tool-1"
        disableConfirm={false}
      />,
    );

    const sending = screen.getByRole("button", { name: "Sending..." });
    expect((sending as HTMLButtonElement).disabled).toBe(true);

    act(() => {
      vi.advanceTimersByTime(60 * 1000);
    });

    const send = screen.getByRole("button", { name: "Send" });
    expect((send as HTMLButtonElement).disabled).toBe(false);
  });
});

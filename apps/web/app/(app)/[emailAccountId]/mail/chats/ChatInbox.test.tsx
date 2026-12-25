// @vitest-environment jsdom

import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { NuqsTestingAdapter } from "nuqs/adapters/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ChatInbox } from "./ChatInbox";

const mocks = vi.hoisted(() => ({
  markChatReadAction: vi.fn(),
  mutate: vi.fn(),
  onUrlUpdate: vi.fn(),
}));

vi.mock("@/utils/actions/chat-read", () => ({
  markChatReadAction: mocks.markChatReadAction,
}));
vi.mock("@/utils/fetch", () => ({ fetchWithAccount: vi.fn() }));
vi.mock("@/utils/actions/email-account-cookie", () => ({}));
vi.mock("swr", () => ({
  default: (key: string[]) => {
    if (key[0] === "chat-read-connections") {
      return {
        data: {
          connections: [
            { id: "connection-1", provider: "SLACK", isConnected: true },
          ],
        },
      };
    }
    if (key[0] === "chat-read-conversations") {
      return {
        data: {
          conversations: [
            {
              id: "conversation-1",
              provider: "SLACK",
              name: "Project room",
              workspaceName: "Example workspace",
              kind: "channel",
              unreadCount: 2,
              lastMessageAt: "2026-12-25T09:30:00.000Z",
              lastMessage: {
                id: "message-1",
                senderName: "Lee",
                sentAt: "2026-12-25T09:30:00.000Z",
                text: "Good. I will tell the landlord.",
                isOwn: false,
              },
            },
          ],
        },
        isLoading: false,
        error: undefined,
        mutate: mocks.mutate,
      };
    }
    return { data: undefined, isLoading: false, error: undefined };
  },
}));
vi.mock("@lingui/react/macro", () => ({
  Trans: ({ children }: { children: unknown }) => children,
  useLingui: () => ({ t: (s: TemplateStringsArray) => s.join("") }),
}));

function renderChatInbox(searchParams = "") {
  return render(
    <NuqsTestingAdapter
      searchParams={searchParams}
      hasMemory
      onUrlUpdate={mocks.onUrlUpdate}
    >
      <ChatInbox emailAccountId="mailbox-1" />
    </NuqsTestingAdapter>,
  );
}

describe("ChatInbox", () => {
  beforeEach(() => {
    mocks.markChatReadAction.mockResolvedValue(undefined);
  });

  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
  });

  it("marks an opened chat read for the displayed mailbox", async () => {
    renderChatInbox();

    fireEvent.click(screen.getByRole("option", { name: /Project room/ }));

    await waitFor(() => {
      expect(mocks.markChatReadAction).toHaveBeenCalledWith("mailbox-1", {
        conversationId: "conversation-1",
      });
    });
  });

  it("keeps the chat open and refreshes the list when marking read fails", async () => {
    mocks.markChatReadAction.mockRejectedValue(new Error("Action failed"));
    renderChatInbox();

    fireEvent.click(screen.getByRole("option", { name: /Project room/ }));

    expect(screen.getByText("Conversation")).toBeTruthy();
    await waitFor(() => expect(mocks.mutate).toHaveBeenCalled());
    expect(screen.queryByText("Action failed")).toBeNull();
  });

  it("opens the conversation named in the address at the start", () => {
    renderChatInbox("?conversationId=conversation-1");

    expect(screen.getByText("Conversation")).toBeTruthy();
    expect(mocks.markChatReadAction).not.toHaveBeenCalled();
  });

  it("puts the chosen conversation in the address", async () => {
    renderChatInbox();

    fireEvent.click(screen.getByRole("option", { name: /Project room/ }));

    await waitFor(() => {
      expect(mocks.onUrlUpdate).toHaveBeenCalled();
    });
    const last = mocks.onUrlUpdate.mock.calls.at(-1)?.[0];
    expect(last.searchParams.get("conversationId")).toBe("conversation-1");
  });
});

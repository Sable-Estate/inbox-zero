// @vitest-environment jsdom

import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ChatInbox } from "./ChatInbox";

const mocks = vi.hoisted(() => ({
  markChatReadAction: vi.fn(),
  mutate: vi.fn(),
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

describe("ChatInbox", () => {
  beforeEach(() => {
    mocks.markChatReadAction.mockResolvedValue(undefined);
  });

  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
  });

  it("marks an opened chat read for the displayed mailbox", async () => {
    render(<ChatInbox emailAccountId="mailbox-1" />);

    fireEvent.click(screen.getByRole("button", { name: /Project room/ }));

    await waitFor(() => {
      expect(mocks.markChatReadAction).toHaveBeenCalledWith("mailbox-1", {
        conversationId: "conversation-1",
      });
    });
  });

  it("keeps the chat open and refreshes the list when marking read fails", async () => {
    mocks.markChatReadAction.mockRejectedValue(new Error("Action failed"));
    render(<ChatInbox emailAccountId="mailbox-1" />);

    fireEvent.click(screen.getByRole("button", { name: /Project room/ }));

    expect(screen.getByText("Conversation")).toBeTruthy();
    await waitFor(() => expect(mocks.mutate).toHaveBeenCalled());
    expect(screen.queryByText("Action failed")).toBeNull();
  });
});

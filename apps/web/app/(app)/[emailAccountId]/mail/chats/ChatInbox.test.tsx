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
  markChatUnreadAction: vi.fn(),
  setChatDoneAction: vi.fn(),
  mutate: vi.fn(),
  onUrlUpdate: vi.fn(),
  toastUndo: vi.fn(),
  connections: [{ id: "connection-1", provider: "SLACK", isConnected: true }],
  menu: { enabled: false } as { enabled: boolean },
  rowTags: undefined as unknown[] | undefined,
  listKeys: [] as unknown[],
}));

vi.mock("@/utils/actions/chat-read", () => ({
  markChatReadAction: mocks.markChatReadAction,
  markChatUnreadAction: mocks.markChatUnreadAction,
  setChatDoneAction: mocks.setChatDoneAction,
}));
vi.mock("@/components/Toast", () => ({ toastUndo: mocks.toastUndo }));
vi.mock("@/utils/fetch", () => ({ fetchWithAccount: vi.fn() }));
vi.mock("@/utils/actions/email-account-cookie", () => ({}));
vi.mock("@/components/tags/use-tags", () => ({
  TAGS_CHANGED_EVENT: "raven:tags-changed",
  withNames: (tags: unknown[]) => tags,
  settlePlaceValue: (_key: string, value: unknown) => value,
  useTagMenu: () => ({
    loaded: true,
    enabled: mocks.menu.enabled,
    stale: false,
    tags: [{ id: "tag-1", name: "Customer", kind: "company" }],
    mailAfter: {},
    refresh: vi.fn(),
  }),
  usePlaceTags: () => ({ tags: [], available: true }),
}));
vi.mock("@/components/tags/TagPicker", () => ({
  TagPicker: ({ places }: { places: unknown[] }) => (
    <div data-testid="tag-picker">{JSON.stringify(places)}</div>
  ),
}));
vi.mock("@/components/tags/OpenTagChips", () => ({
  OpenTagChips: () => null,
}));
vi.mock("swr", () => ({
  default: (key: string[] | null) => {
    if (!key) return { data: undefined, isLoading: false, mutate: vi.fn() };
    if (key[0] === "chat-read-connections")
      return { data: { connections: mocks.connections } };
    if (key[0] === "chat-read-conversations") {
      mocks.listKeys.push(key);
      return {
        data: {
          forTag: key[4] ?? "",
          conversations: [
            {
              id: "conversation-1",
              provider: "SLACK",
              name: "Project room",
              workspaceName: "Example workspace",
              kind: "CHANNEL",
              unreadCount: 2,
              isDone: false,
              tags: mocks.rowTags,
              tagsAvailable: true,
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
    return {
      data: {
        conversation: {
          id: "conversation-1",
          provider: "SLACK",
          name: "Project room",
          openUrl: "https://app.slack.com/client/W/C",
          isDone: false,
        },
        messages: [
          {
            id: "message-1",
            senderId: "U1",
            senderName: "Lee",
            sentAt: "2026-12-25T09:30:00.000Z",
            text: "Hello <@U2>",
            permalink: null,
            threadId: null,
            isRead: true,
            isOwn: false,
          },
        ],
        hasMore: false,
        position: null,
      },
      isLoading: false,
      error: undefined,
    };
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
    mocks.connections = [
      { id: "connection-1", provider: "SLACK", isConnected: true },
    ];
    mocks.menu = { enabled: false };
    mocks.rowTags = undefined;
    mocks.listKeys = [];
    mocks.markChatReadAction.mockResolvedValue(undefined);
    mocks.markChatUnreadAction.mockResolvedValue(undefined);
    mocks.setChatDoneAction.mockResolvedValue(undefined);
  });
  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
  });

  it("marks an opened chat read and shows the last channel line", async () => {
    renderChatInbox();
    expect(
      screen.getByText("Lee: Good. I will tell the landlord."),
    ).toBeTruthy();
    fireEvent.click(screen.getByRole("option", { name: /Project room/ }));
    await waitFor(() =>
      expect(mocks.markChatReadAction).toHaveBeenCalledWith("mailbox-1", {
        conversationId: "conversation-1",
      }),
    );
  });

  it("keeps chat open and refreshes when marking read fails", async () => {
    mocks.markChatReadAction.mockRejectedValue(new Error("Action failed"));
    renderChatInbox();
    fireEvent.click(screen.getByRole("option", { name: /Project room/ }));
    await waitFor(() => expect(mocks.mutate).toHaveBeenCalled());
    expect(screen.getAllByText("Project room")).toHaveLength(2);
  });

  it("shows no tabs with one linked app and both app tabs with two", () => {
    const { unmount } = renderChatInbox();
    expect(screen.queryByRole("button", { name: "All" })).toBeNull();
    unmount();
    mocks.connections = [
      { id: "connection-1", provider: "SLACK", isConnected: true },
      { id: "connection-2", provider: "TEAMS", isConnected: true },
    ];
    renderChatInbox();
    expect(screen.getByRole("button", { name: "All" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Slack" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Teams" })).toBeTruthy();
  });

  it("explains the empty state when no app is linked", () => {
    mocks.connections = [];
    renderChatInbox();
    expect(screen.getByText(/Connect Slack or Teams/)).toBeTruthy();
    expect(
      screen.getByRole("link", { name: "Settings" }).getAttribute("href"),
    ).toBe("/mailbox-1/channels");
  });

  it("uses the route openUrl and never renders raw Slack mention code", () => {
    renderChatInbox("?conversationId=conversation-1");
    expect(
      screen.getByRole("link", { name: /Open in Slack/ }).getAttribute("href"),
    ).toBe("https://app.slack.com/client/W/C");
    expect(screen.getByText("Hello someone")).toBeTruthy();
  });

  it("offers full-width mobile navigation with Back and 44px actions", () => {
    renderChatInbox("?conversationId=conversation-1");
    expect(screen.getByRole("button", { name: "Back" }).className).toContain(
      "min-h-11",
    );
    expect(
      screen.getAllByRole("button", { name: "Done" })[1].className,
    ).toContain("min-h-11");
  });

  it("supports arrow, Enter and Escape keyboard navigation", async () => {
    renderChatInbox();
    fireEvent.keyDown(document, { key: "ArrowDown" });
    fireEvent.keyDown(document, { key: "Enter" });
    await waitFor(() => expect(mocks.markChatReadAction).toHaveBeenCalled());
    fireEvent.keyDown(document, { key: "Escape" });
    await waitFor(() => expect(mocks.onUrlUpdate).toHaveBeenCalled());
  });

  it("marks unread with U and Done with E, except while typing", async () => {
    renderChatInbox("?conversationId=conversation-1");
    fireEvent.keyDown(document, { key: "u" });
    await waitFor(() => expect(mocks.markChatUnreadAction).toHaveBeenCalled());
    fireEvent.keyDown(document, { key: "e" });
    await waitFor(() =>
      expect(mocks.setChatDoneAction).toHaveBeenCalledWith("mailbox-1", {
        conversationId: "conversation-1",
        done: true,
      }),
    );
    mocks.setChatDoneAction.mockClear();
    const input = document.createElement("input");
    document.body.append(input);
    fireEvent.keyDown(input, { key: "e" });
    expect(mocks.setChatDoneAction).not.toHaveBeenCalled();
    input.remove();
  });

  it("undoes Done through the toast action", async () => {
    renderChatInbox("?conversationId=conversation-1");
    fireEvent.click(screen.getAllByRole("button", { name: "Done" })[1]);
    await waitFor(() => expect(mocks.toastUndo).toHaveBeenCalled());
    await mocks.toastUndo.mock.calls[0][0].onUndo();
    expect(mocks.setChatDoneAction).toHaveBeenLastCalledWith("mailbox-1", {
      conversationId: "conversation-1",
      done: false,
    });
  });

  it("engine off: no chip, button, filter or picker, and key T does nothing", () => {
    renderChatInbox("?conversationId=conversation-1");
    expect(screen.queryByRole("button", { name: "Tags" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Tag" })).toBeNull();
    fireEvent.keyDown(document, { key: "t" });
    expect(screen.queryByTestId("tag-picker")).toBeNull();
  });

  it("engine on: the row shows its tags, the open conversation has Tags, and T opens the picker for it", () => {
    mocks.menu = { enabled: true };
    mocks.rowTags = [{ id: "tag-1", name: "Customer", kind: "company" }];
    renderChatInbox("?conversationId=conversation-1");
    expect(screen.getByText("Customer")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Tag" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Tags" }));
    expect(screen.getByTestId("tag-picker").textContent).toContain(
      "conversation-1",
    );
    cleanup();
    renderChatInbox("?conversationId=conversation-1");
    fireEvent.keyDown(document, { key: "t" });
    expect(screen.getByTestId("tag-picker").textContent).toContain(
      '"kind":"conversation"',
    );
  });

  it("filters the list by the tag in the address", () => {
    mocks.menu = { enabled: true };
    renderChatInbox("?tag=tag-1");
    expect(mocks.listKeys.at(-1)).toEqual([
      "chat-read-conversations",
      "mailbox-1",
      "ALL",
      false,
      "tag-1",
    ]);
  });

  it("other keys do nothing while the tag picker is open", () => {
    mocks.menu = { enabled: true };
    renderChatInbox("?conversationId=conversation-1");
    fireEvent.keyDown(document, { key: "t" });
    expect(screen.getByTestId("tag-picker")).toBeTruthy();
    fireEvent.keyDown(document, { key: "e" });
    fireEvent.keyDown(document, { key: "u" });
    expect(mocks.setChatDoneAction).not.toHaveBeenCalled();
    expect(mocks.markChatUnreadAction).not.toHaveBeenCalled();
  });
});
